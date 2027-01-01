// 人直接結案，不執行剩下的步驟；和跳步、換版也會用的：替經過的決策點補答案、確認卡片沒被別人改過
import { and, eq, exists, sql } from "drizzle-orm";
import {
  ApiError,
  invalid,
  type Db,
  type Person,
  type Statement,
} from "../../api.ts";
import type { CloseSelection } from "../../cards/card-status.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { cards } from "../../db/schema.ts";
import { isPaused } from "./flow-advance.ts";
import type { FlowAsks } from "./flow-asks.ts";
import type { CardStep } from "../flow-card-types.ts";
import {
  addEventIf,
  addLogIf,
  FLOW_STEP,
  JUMP,
  personLog,
  saveMark,
  type NewEvent,
} from "./flow-card-writes.ts";
import type {
  CardPeople,
  LoadedNewFlow,
  Scope,
  WorkflowView,
} from "../flow-loaded-types.ts";
import { isDecision, isV2 } from "../flow-rules.ts";
import { readText, type FlowStepOpen } from "./flow-step-open.ts";
import type { DecisionOption, Step } from "../flow-types.ts";

const CLOSED = ["已完成", "已取消", "已封存"];
const OVER = ["done", "skipped", "notRun"];
/** 暫停、繼續的 condition_id */
export const PAUSE = "__pause__";

/** 跳過、結案、換版時，平台替決策點補的答案 */
export const chosenBy = (
  { id }: Step,
  option: DecisionOption,
  reason: string,
): Omit<NewEvent, "by" | "at"> => ({
  stepId: id,
  ev: "choose",
  value: { optionId: option.id, label: option.label, jump: true },
  reason,
});
/** 要經過這個決策點走到後面那幾步，該選哪個答案 */
export function passingOption(
  step: Step,
  later: Step[],
  wanted?: string,
): DecisionOption | undefined {
  if (!isDecision(step)) return undefined;
  const { options } = step.decision;
  const via = later
    .map((next) => (isV2(next) ? next.via?.[step.id]?.[0] : undefined))
    .find(Boolean);
  const id = wanted || via || options[0]?.id;
  return options.find((option) => option.id === id);
}

/** 讀了之後沒有人改過這張卡 */
export const isSameVersion = (orm: Orm, { seq, version }: Card) =>
  exists(
    orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(and(eq(cards.seq, seq), eq(cards.version, version))),
  );
export const bumpVersion = (orm: Orm, { seq, version }: Card) =>
  orm
    .update(cards)
    .set({ version: sql`${cards.version} + 1` })
    .where(and(eq(cards.seq, seq), eq(cards.version, version)));
export const cardConflict = () =>
  new ApiError(409, "CONFLICT", "這張卡片剛被別人修改過，請重新讀取後再試。");

interface Deps extends Pick<CardPeople, "peopleMap"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  open: Pick<FlowStepOpen, "notify">;
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedNewFlow,
    me: Person,
  ): Promise<CardStep[]>;
  after(card: Card, ctx: Scope, me: Person): Promise<WorkflowView>;
  dismissSteps: FlowAsks["dismissSteps"];
}
export function flowClose({
  orm,
  db,
  nowIso,
  cardKey,
  peopleMap,
  open: { notify },
  stepsOf,
  after,
  dismissSteps,
}: Deps) {
  /** 直接結案：沒走完的標略過、沒選的決策點視為選第一個，不執行任何步驟。卡片被別人改過就整個不做 */
  async function closeFlow(
    ctx: Scope,
    me: Person,
    card: Card,
    loaded: LoadedNewFlow,
    body: { reason?: unknown; result?: unknown },
    selection?: CloseSelection,
  ) {
    if (CLOSED.includes(card.status))
      throw new ApiError(409, "CARD_CLOSED", "這張卡已經結案");
    const reason = readText(body.reason);
    if (!reason) throw invalid("結案一定要寫原因（reason）");
    const result = body.result ?? "done";
    if (result !== "done" && result !== "dropped")
      throw invalid("result 只能是 done 或 dropped");
    const { flow, v2 } = loaded;
    const steps = await stepsOf(card, ctx, loaded, me);
    const at = nowIso();
    const isSame = isSameVersion(orm, card);
    const skipped: string[] = [];
    const statements: Statement[] = [];
    const add = (event: Omit<NewEvent, "by" | "at">) =>
      statements.push(
        asStatement(
          addEventIf(orm, card.seq, { ...event, by: me.id, at }, isSame),
        ),
      );
    if (isPaused(loaded))
      add({ stepId: FLOW_STEP, conditionId: PAUSE, ev: "resume" });
    for (const step of flow.steps) {
      const current = steps.find(({ stepId }) => stepId === step.id);
      if (OVER.includes(current?.status ?? "")) continue;
      if (isDecision(step)) {
        const [first] = step.decision.options;
        add(chosenBy(step, first, `直接結案時視為選了「${first.label}」`));
        continue;
      }
      statements.push(
        asStatement(
          saveMark(
            orm,
            {
              card_seq: card.seq,
              flow_id: flow.id,
              step_id: step.id,
              name: step.name,
              status: "skipped",
              revision: v2.lock.revision,
              reason: `直接結案略過：${reason}`,
              sha: null,
              by_id: me.id,
              at,
            },
            isSame,
          ),
        ),
      );
      skipped.push(step.name);
    }
    add({
      stepId: FLOW_STEP,
      conditionId: JUMP,
      ev: "jump",
      value: {
        dir: "close",
        skipped,
        result,
        ...(selection ? { childSelection: selection } : {}),
      },
      reason,
    });
    const text = `流程直接結案，${result === "dropped" ? "不做了" : "已完成"}（原因：${reason}${skipped.length ? `；略過：${skipped.join("、")}` : ""}）`;
    statements.push(
      asStatement(addLogIf(orm, personLog(card.seq, at, me, text), isSame)),
      asStatement(bumpVersion(orm, card)),
    );
    const changed = (await db.batch(statements)).at(-1);
    if (!changed) throw cardConflict();
    card.version += 1;
    // 還掛著的「輪到你做、請你同意」一起收掉，不要事後又把人叫起來
    if (flow.steps.length)
      await dismissSteps(
        card.seq,
        flow.steps.map(({ id }) => id),
        at,
      );
    const view = await after(card, ctx, me);
    // 負責人是 AI 就不發，不叫醒任何 AI
    const owner = (await peopleMap(ctx)).get(card.owner_id ?? "");
    if (owner?.kind === "human")
      await notify(
        ctx,
        me,
        card,
        [owner.id],
        `[通知] ${cardKey(card)} 已由專案負責人直接結案（原因：${reason}），不用再做。`,
        `flowv2_close_${card.seq}_${at}`,
        false,
      );
    return view;
  }

  return { closeFlow };
}
export type FlowClose = ReturnType<typeof flowClose>;
