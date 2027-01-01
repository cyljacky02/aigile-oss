// 換流程版本：專案負責人把卡片換到現在的版本（或另一條流程），從選的那一步重走。
// 以前做過的對到新版的步驟；沒改過的步驟留著，要同意的一律重來
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type Person,
  type Statement,
} from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { card_flows, card_step_events, card_steps } from "../../db/schema.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep, StepMark } from "../flow-card-types.ts";
import { addEvent, addLog, personLog, saveMark } from "./flow-card-writes.ts";
import { chosenBy, passingOption } from "./flow-close.ts";
import type {
  LoadedFlow,
  NoFlow,
  ReleaseBatches,
  Scope,
} from "../flow-loaded-types.ts";
import {
  ancestors,
  descendants,
  hasV2,
  isDecision,
  PROTECT_ACTIONS,
} from "../flow-rules.ts";
import { checksOf, mapSteps, settingsOf } from "./flow-version-steps.ts";
import { flowOff, type FlowStepOpen } from "./flow-step-open.ts";
import type { Flow, FlowDefinition, Step } from "../flow-types.ts";

interface Deps {
  orm: Orm;
  db: Db;
  nowIso(): string;
  open: Pick<FlowStepOpen, "start" | "assertHumanLead">;
  load: FlowCardLoad["load"];
  readLock: FlowCardLoad["readLock"];
  readMarks: FlowCardLoad["readMarks"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow | NoFlow,
    me: Person,
  ): Promise<CardStep[]>;
  after(
    card: Card,
    ctx: Scope,
    me: Person,
    previous: LoadedFlow | null,
  ): Promise<object>;
  releaseBatches: Pick<ReleaseBatches, "flowFor" | "except">;
  readWorkflow(project: string): Promise<FlowDefinition>;
  v2On(project: string): Promise<boolean>;
}

function parseFlow(text: string | undefined) {
  try {
    return JSON.parse(text ?? "null") as Flow | null;
  } catch {
    return null;
  }
}

export function flowVersion({
  orm,
  db,
  nowIso,
  open: { start, assertHumanLead },
  load,
  readLock,
  readMarks,
  stepsOf,
  after,
  releaseBatches: { flowFor, except },
  readWorkflow,
  v2On,
}: Deps) {
  /** 步驟代號變了：事件搬過去，重來的範圍、選過的答案也改成新的代號 */
  async function moveEvents(
    { seq }: Card,
    map: Map<string, string>,
    steps: Step[],
  ): Promise<Statement[]> {
    const moved = [...map].filter(([from, to]) => from !== to);
    if (!moved.length) return [];
    const statements = moved.map(([from, to]) =>
      asStatement(
        orm
          .update(card_step_events)
          .set({ step_id: to })
          .where(
            and(
              eq(card_step_events.card_seq, seq),
              eq(card_step_events.step_id, from),
            ),
          ),
      ),
    );
    const newId = (id: string) => map.get(id) || id;
    const rows = await orm
      .select()
      .from(card_step_events)
      .where(
        and(
          eq(card_step_events.card_seq, seq),
          inArray(card_step_events.ev, ["back", "version", "jump", "choose"]),
        ),
      );
    for (const row of rows) {
      const saved = parseFields(row.value);
      if (!saved) continue;
      const { range, optionId, label } = saved;
      const changes: EventFields = {};
      if (Array.isArray(range) && range.some((id) => newId(id) !== id))
        changes.range = range.map(newId);
      const step = steps.find(({ id }) => id === newId(row.step_id));
      if (row.ev === "choose" && optionId && label && isDecision(step)) {
        const { options } = step.decision;
        const sameLabel = options.find((option) => option.label === label);
        if (sameLabel && !options.some(({ id }) => id === optionId))
          changes.optionId = sameLabel.id;
      }
      if (Object.keys(changes).length)
        statements.push(
          asStatement(
            orm
              .update(card_step_events)
              .set({ value: JSON.stringify({ ...saved, ...changes }) })
              .where(eq(card_step_events.seq, row.seq)),
          ),
        );
    }
    return statements;
  }
  /** 做過的紀錄搬到新的流程和代號 */
  const moveMarks = (
    card: Card,
    flow: Flow,
    oldFlowId: string,
    marks: StepMark[],
    map: Map<string, string>,
  ): Statement[] =>
    marks.flatMap((mark) => {
      const to = map.get(mark.step_id);
      if (!to || (to === mark.step_id && oldFlowId === flow.id)) return [];
      const name = flow.steps.find(({ id }) => id === to)?.name || mark.name;
      return [
        asStatement(
          orm
            .delete(card_steps)
            .where(
              and(
                eq(card_steps.card_seq, card.seq),
                eq(card_steps.flow_id, oldFlowId),
                eq(card_steps.step_id, mark.step_id),
              ),
            ),
        ),
        asStatement(
          saveMark(orm, {
            ...mark,
            card_seq: card.seq,
            flow_id: flow.id,
            step_id: to,
            name,
          }),
        ),
      ];
    });

  /** 選的那一步前面還沒做的：標略過、補上答案，選的那一步才會是現在的步驟 */
  async function fillBefore(
    ctx: Scope,
    me: Person,
    card: Card,
    flow: Flow,
    target: Step,
    revision: number,
    at: string,
  ) {
    const before = ancestors(flow, target.id);
    if (!before.size) return null;
    const loaded = await load(card, ctx);
    const steps = await stepsOf(card, ctx, loaded, me);
    const statements: Statement[] = [];
    const later = [target, ...flow.steps.filter(({ id }) => before.has(id))];
    for (const step of flow.steps) {
      if (!before.has(step.id)) continue;
      const status = steps.find(({ stepId }) => stepId === step.id)?.status;
      if (status && ["done", "skipped", "notRun"].includes(status)) continue;
      if (isDecision(step)) {
        const option = passingOption(step, later);
        if (option)
          statements.push(
            asStatement(
              addEvent(orm, card.seq, {
                ...chosenBy(
                  step,
                  option,
                  `換到 v${revision} 時視為選了「${option.label}」`,
                ),
                by: me.id,
                at,
              }),
            ),
          );
        continue;
      }
      statements.push(
        asStatement(
          saveMark(orm, {
            card_seq: card.seq,
            flow_id: flow.id,
            step_id: step.id,
            name: step.name,
            status: "skipped",
            revision,
            reason: `換到 v${revision}（從「${target.name}」開始）略過`,
            sha: null,
            by_id: me.id,
            at,
          }),
        ),
      );
    }
    if (statements.length) await db.batch(statements);
    return loaded.flow ? loaded : null;
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/cards/:id/flow-version",
    async (c) => {
      const { me, ctx, card, body } = await start(c);
      await assertHumanLead(ctx, me, card, "只有專案負責人能換流程版本");
      if (!(await v2On(card.project))) throw flowOff();
      const definition = await readWorkflow(card.project);
      const { revision, flows, mode } = definition;
      if (body.revision !== revision)
        throw new ApiError(
          409,
          "REVISION_CONFLICT",
          `只能換到目前的流程版本 v${revision}`,
        );
      // 給 flowId 就換成清單裡那一條；沒給是卡片類型對到的
      const { flowId } = body;
      const isChosen = flowId !== undefined && flowId !== null;
      const pickFlow = async () => {
        if (mode !== "configured") return null;
        return isChosen
          ? flows.find(({ id }) => id === flowId)
          : flowFor(definition, card, await except(card.seq));
      };
      const flow = await pickFlow();
      if (!flow || !hasV2(flow))
        throw invalid(
          isChosen
            ? "flowId 要是目前清單裡有新版步驟的流程"
            : "這張卡現在對到的流程沒有新版步驟",
        );
      const from = body.fromStepId ?? flow.steps[0]?.id;
      const target = flow.steps.find(({ id }) => id === from);
      if (!target) throw invalid("fromStepId 不在新版流程裡");

      const old = await readLock(card.seq);
      const oldFlow = parseFlow(old?.snapshot);
      const marks = old ? await readMarks(card.seq, old.flow_id) : [];
      ctx.mark("flow-version-read");
      const map = old
        ? mapSteps(oldFlow?.steps ?? [], marks, flow.steps)
        : new Map<string, string>();
      const isUpgrade =
        !!old && (old.revision !== revision || old.flow_id !== flow.id);
      const changed: string[] = [];
      const kept: Step[] = [];
      if (isUpgrade)
        for (const [oldId, newId] of map) {
          const previous = oldFlow?.steps.findLast(({ id }) => id === oldId);
          const next = flow.steps.findLast(({ id }) => id === newId);
          if (!previous || !next) continue;
          if (checksOf(previous) !== checksOf(next)) changed.push(newId);
          // 平台保護的動作重走時一律重新同意
          if (
            !PROTECT_ACTIONS.has(next.action) &&
            settingsOf(previous) === settingsOf(next)
          )
            kept.push(next);
        }
      // 選了後面的步驟，前面改過檢查或同意的還是要重來
      const keptIds = [...new Set(kept.map(({ id }) => id))];
      const range = [
        ...new Set([target.id, ...descendants(flow, target.id), ...changed]),
      ].filter((id) => !keptIds.includes(id));
      const at = nowIso();
      const lock = {
        flow_id: flow.id,
        revision,
        snapshot: JSON.stringify(flow),
        from_step: target.id,
        set_by: me.id,
        at,
      };
      const newFlow =
        old && old.flow_id !== flow.id
          ? `，換流程「${oldFlow?.name || "已刪除"}」→「${flow.name}」`
          : "";
      const keptText = kept.length
        ? ` 保留：${kept.map(({ name }) => name).join("、")}`
        : "";
      const text = `流程版本 ${old ? `v${old.revision}` : "（沒鎖）"} → v${revision}${newFlow}，從「${target.name}」重走${keptText}`;
      await db.batch([
        asStatement(
          orm
            .insert(card_flows)
            .values({ card_seq: card.seq, ...lock })
            .onConflictDoUpdate({ target: card_flows.card_seq, set: lock }),
        ),
        ...moveMarks(card, flow, old?.flow_id ?? "", marks, map),
        ...(await moveEvents(card, map, flow.steps)),
        asStatement(
          addEvent(orm, card.seq, {
            stepId: target.id,
            ev: "version",
            value: {
              from: old?.revision ?? null,
              to: revision,
              fromStepId: target.id,
              range,
              ...(kept.length ? { preserved: keptIds } : {}),
            },
            by: me.id,
            at,
          }),
        ),
        asStatement(addLog(orm, personLog(card.seq, at, me, text))),
      ]);
      const loaded = isUpgrade
        ? null
        : await fillBefore(ctx, me, card, flow, target, revision, at);
      return c.json(await after(card, ctx, me, loaded));
    },
  );
  return { routes };
}

interface EventFields {
  range?: string[];
  optionId?: string;
  label?: string;
}
function parseFields(text: string | null) {
  try {
    return JSON.parse(text || "null") as EventFields | null;
  } catch {
    return null;
  }
}
