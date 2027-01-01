// 專案負責人跳到某一步。平台保護的動作不能跳過；跳過的步驟標略過，經過的決策點補上答案
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type Statement,
  type Viewer,
} from "../../api.ts";
import type { CloseSelection } from "../../cards/card-status.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { isPaused } from "./flow-advance.ts";
import type { CardStep } from "../flow-card-types.ts";
import {
  addEvent,
  addLog,
  FLOW_STEP,
  JUMP,
  personLog,
  saveMark,
  type NewEvent,
} from "./flow-card-writes.ts";
import {
  chosenBy,
  passingOption,
  PAUSE,
  type FlowClose,
} from "./flow-close.ts";
import type {
  CardPeople,
  LoadedNewFlow,
  Scope,
  WorkflowView,
} from "../flow-loaded-types.ts";
import { choicesOf, deadOf } from "../state/flow-progress.ts";
import {
  ancestors,
  descendants,
  isDecision,
  isV2,
  pathState,
  PROTECT_ACTIONS,
  routeTo,
} from "../flow-rules.ts";
import { readText, type FlowStepOpen } from "./flow-step-open.ts";
import type { Step } from "../flow-types.ts";

interface Deps extends Pick<CardPeople, "projectsOf" | "roIn"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  peopleMap(ctx: Scope): Promise<People>;
  open: FlowStepOpen;
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedNewFlow,
    me: Person,
  ): Promise<CardStep[]>;
  after(card: Card, ctx: Scope, me: Person): Promise<WorkflowView>;
  closeFlow: FlowClose["closeFlow"];
  /** 讀人挑的子卡 */
  closeSelection(
    me: Viewer,
    card: Card,
    body: Record<string, unknown>,
  ): Promise<CloseSelection>;
}
const isAuto = (step: Step) => isV2(step) && !!step.auto;

export function flowJump({
  orm,
  db,
  nowIso,
  cardKey,
  peopleMap,
  projectsOf,
  roIn,
  open: { start, openFlow, assertHumanLead, notify },
  stepsOf,
  after,
  closeFlow,
  closeSelection,
}: Deps) {
  /** 要跳到這一步，沿路要補什麼。答案在另一條分支就算出要改選哪些，不然跳了又彈回原來那條 */
  function planJump(
    card: Card,
    { flow, v2 }: LoadedNewFlow,
    steps: CardStep[],
    target: Step,
  ) {
    const statusOf = (id: string) =>
      steps.find(({ stepId }) => stepId === id)?.status ?? "";
    const chosen = Object.fromEntries(
      [...choicesOf(flow, v2.events)].map(([id, choice]) => [
        id,
        choice.optionId,
      ]),
    );
    const route = routeTo(flow, target.id, chosen, v2.size);
    const switched = flow.steps.filter(
      ({ id }) => route[id] && chosen[id] && route[id] !== chosen[id],
    );
    const reached = pathState(flow, {
      choice: { ...chosen, ...route },
      closed: () => true,
      size: v2.size,
    });
    const isUnreachable = (id: string) =>
      ["dead", "skip"].includes(reached.get(id) ?? "");
    const blocked = (message: string) =>
      new ApiError(409, "JUMP_BLOCKED", message);
    if (isUnreachable(target.id))
      throw blocked(`這張卡不會走到「${target.name}」，不能跳過去`);
    const dead = deadOf(flow, choicesOf(flow, v2.events), v2.size);
    // 改選後走不到的、本來就因為卡片大小不走的，不用管
    const isPending = ({ id }: Step) =>
      !["done", "skipped"].includes(statusOf(id)) &&
      !isUnreachable(id) &&
      (statusOf(id) !== "notRun" || dead.has(id));
    const after = [...descendants(flow, target.id)];
    const MOVED = ["done", "skipped", "ready", "review", "stuck"];
    const isRedo =
      ["已完成", "已封存"].includes(card.status) ||
      [target.id, ...after].some((id) => MOVED.includes(statusOf(id)));
    // 換分支一律當成往前跳：新的分支前面沒做的要標略過
    const isBackward = isRedo && !switched.length;
    const before = ancestors(flow, target.id);
    const path = isBackward
      ? []
      : flow.steps.filter(
          (step) =>
            before.has(step.id) && (isPending(step) || switched.includes(step)),
        );
    const guarded = path.find(
      (step) => PROTECT_ACTIONS.has(step.action) || isAuto(step),
    );
    if (guarded)
      throw blocked(`中間有「${guarded.name}」要先經過，不能直接跳過`);
    return {
      route,
      switched,
      path,
      isBackward,
      isRedo,
      range: [target.id, ...after],
    };
  }
  function jumpStatements(
    card: Card,
    loaded: LoadedNewFlow,
    target: Step,
    {
      route,
      switched,
      path,
      isBackward,
      isRedo,
      range,
    }: ReturnType<typeof planJump>,
    reason: string,
    me: Person,
    at: string,
  ) {
    const statements: Statement[] = [];
    const add = (event: Omit<NewEvent, "by" | "at">) =>
      statements.push(
        asStatement(addEvent(orm, card.seq, { ...event, by: me.id, at })),
      );
    const log = (text: string) =>
      statements.push(
        asStatement(addLog(orm, personLog(card.seq, at, me, text))),
      );
    const jump = (value: object) =>
      add({
        stepId: target.id,
        conditionId: JUMP,
        ev: "jump",
        value,
        reason,
      });
    if (isPaused(loaded))
      add({ stepId: FLOW_STEP, conditionId: PAUSE, ev: "resume" });
    // 後面已經在走、走過的先作廢
    if (isRedo) jump({ dir: "back", range });
    if (isBackward) {
      log(`流程跳到「${target.name}」重走（原因：${reason}）`);
      return statements;
    }
    const autoChoices: string[] = [];
    const skipped: string[] = [];
    for (const step of path) {
      if (!isDecision(step)) {
        statements.push(
          asStatement(
            saveMark(orm, {
              card_seq: card.seq,
              flow_id: loaded.flow.id,
              step_id: step.id,
              name: step.name,
              status: "skipped",
              revision: 1, // 沿用舊的：流程快照裡沒有版本，一直都是 1
              reason: `跳步略過：${reason}`,
              sha: null,
              by_id: me.id,
              at,
            }),
          ),
        );
        skipped.push(step.name);
        continue;
      }
      const option = passingOption(step, [target, ...path], route[step.id]);
      if (!option) continue;
      const isSwitched = switched.includes(step);
      add(
        chosenBy(
          step,
          option,
          isSwitched
            ? `跳到另一條分支，改選「${option.label}」`
            : `跳步時視為選了「${option.label}」`,
        ),
      );
      autoChoices.push(
        `${step.name}${isSwitched ? "改選" : "→"}${option.label}`,
      );
    }
    jump({ dir: "forward", skipped, autoChoices });
    const extra = [
      skipped.length ? `略過：${skipped.join("、")}` : "",
      autoChoices.join("、"),
    ].filter(Boolean);
    log(`流程跳到「${target.name}」（原因：${[reason, ...extra].join("；")}）`);
    return statements;
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/cards/:id/flow-jump",
    async (c) => {
      const { me, ctx, card, body } = await start(c);
      await assertHumanLead(ctx, me, card, "只有專案負責人能跳轉流程");
      const loaded = await openFlow(card, ctx);
      if (body.stepId === "__close__") {
        const selection = await closeSelection(me, card, body);
        return c.json(await closeFlow(ctx, me, card, loaded, body, selection));
      }
      const target = loaded.flow.steps.find(({ id }) => id === body.stepId);
      if (!target) throw invalid("stepId 不在這張卡的流程裡");
      if (
        isDecision(target) ||
        isAuto(target) ||
        PROTECT_ACTIONS.has(target.action)
      )
        throw invalid(
          "這一步不能當跳轉目的地（保護動作、決策點或自動步驟不開放）",
        );
      const reason = readText(body.reason);
      if (!reason) throw invalid("跳轉一定要寫原因（reason）");
      const steps = await stepsOf(card, ctx, loaded, me);
      const plan = planJump(card, loaded, steps, target);
      const at = nowIso();
      await db.batch(
        jumpStatements(card, loaded, target, plan, reason, me, at),
      );
      const view = await after(card, ctx, me);
      const doer = view.steps?.find(({ stepId }) => stepId === target.id)?.doer;
      const members = body.notifyMembers
        ? [...(await peopleMap(ctx)).values()].filter(
            (person) =>
              person.status === "active" &&
              projectsOf(person).includes(card.project) &&
              !roIn(person, card.project),
          )
        : [];
      await notify(
        ctx,
        me,
        card,
        [card.owner_id, doer?.participantId, ...members.map(({ id }) => id)],
        `[通知] ${cardKey(card)} 流程已跳到「${target.name}」（原因：${reason}）`,
        `flowv2_jump_${card.seq}_${target.id}_${at}`,
      );
      return c.json(view);
    },
  );
  return { routes };
}
