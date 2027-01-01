// 退回：作廢要重來的步驟、記第幾次；超過上限不退，改請人決定
import type { Db, Person, Statement } from "../../api.ts";
import type { Card } from "../../cards/card-view.ts";
import { asStatement, type Orm } from "../../db/client.ts";
import { backTarget, DEFAULT_BACK } from "../state/flow-back.ts";
import type { FlowCardLoad } from "./flow-card-load.ts";
import type { CardStep } from "../flow-card-types.ts";
import { addEvent, addLog, personLog } from "./flow-card-writes.ts";
import type {
  BackState,
  CheckState,
  RequireState,
} from "../flow-condition-types.ts";
import { conditionsOf } from "../state/flow-conditions.ts";
import {
  isNewFlow,
  type LoadedFlow,
  type LoadedNewFlow,
  type Scope,
} from "../flow-loaded-types.ts";
import { choicesOf, deadOf } from "../state/flow-progress.ts";
import { isV2, runs } from "../flow-rules.ts";
import type { FlowStepOpen } from "./flow-step-open.ts";
import type { Back, Step } from "../flow-types.ts";

/** 不過的條件：退到哪、退過幾次 */
type Rejected = { id: string } & Partial<Pick<BackState, "back" | "backCount">>;

interface Deps extends Pick<FlowStepOpen, "whoIds" | "leadsOf" | "notify"> {
  orm: Orm;
  db: Db;
  nowIso(): string;
  cardKey(card: Card): string;
  load: FlowCardLoad["load"];
  stepsOf(
    card: Card,
    ctx: Scope,
    loaded: LoadedFlow,
    me: Person,
  ): Promise<CardStep[]>;
  after(card: Card, ctx: Scope, me: Person): Promise<unknown>;
  syncFlow(seq: number, ctx: Scope): Promise<unknown>;
}
export function flowSendBack({
  orm,
  db,
  nowIso,
  cardKey,
  load,
  stepsOf,
  after,
  syncFlow,
  whoIds,
  leadsOf,
  notify,
}: Deps) {
  /** round：第幾次。skip：另外會通知的人。before：要一起存的 */
  async function sendBack(
    ctx: Scope,
    me: Person,
    card: Card,
    { flow, v2 }: LoadedNewFlow,
    step: Pick<Step, "id">,
    back: Back,
    reason: string,
    round: number,
    { skip = [], before = [] }: { skip?: string[]; before?: Statement[] } = {},
  ) {
    const walks = runs(v2.size);
    const dead = deadOf(flow, choicesOf(flow, v2.events), v2.size);
    const target = backTarget(
      flow,
      step.id,
      back,
      (item) => walks(item) && !dead.has(item.id),
    );
    const { to, tos, range, note } = target;
    const nameOf = (id: string) =>
      flow.steps.find((item) => item.id === id)?.name || id;
    const namesOf = (ids: string[]) => ids.map(nameOf).join("、");
    const at = nowIso();
    const line = `流程「${nameOf(step.id)}」退回到「${namesOf(tos)}」${round ? `（第 ${round} 次）` : ""}${note ? `；${note}` : ""}：${reason}`;
    await db.batch([
      ...before,
      asStatement(
        addEvent(orm, card.seq, {
          stepId: step.id,
          ev: "back",
          round: round || null,
          value: {
            to,
            ...(tos.length > 1 ? { tos } : {}),
            range,
            from: step.id,
            ...(note ? { note } : {}),
          },
          reason,
          by: me.id,
          at,
        }),
      ),
      asStatement(addLog(orm, personLog(card.seq, at, me, line))),
    ]);
    await notify(
      ctx,
      me,
      card,
      skip.includes(card.owner_id ?? "") ? [] : [card.owner_id],
      `[通知] ${cardKey(card)} ${line}\n要重做的步驟：${namesOf(range)}；之前的點頭作廢、要重簽。`,
      `flowv2_back_${card.seq}_${step.id}_${Date.parse(at)}`,
    );
    return target;
  }

  /** 不同意、不符合、缺件。超過上限那次沒有退，不佔次數 */
  async function reject(
    ctx: Scope,
    me: Person,
    card: Card,
    loaded: LoadedNewFlow,
    step: Pick<Step, "id" | "name">,
    condition: Rejected,
    reason: string,
    skip: string[] = [],
  ) {
    const back = { ...DEFAULT_BACK, ...condition.back };
    const round = (condition.backCount || 0) + 1;
    const { max } = back;
    const isOver = max !== null && round > max;
    const at = nowIso();
    const event = {
      stepId: step.id,
      conditionId: condition.id,
      reason,
      by: me.id,
      at,
    };
    const rejected = asStatement(
      addEvent(orm, card.seq, {
        ...event,
        ev: "reject",
        round: isOver ? null : round,
      }),
    );
    if (!isOver) {
      const target = await sendBack(
        ctx,
        me,
        card,
        loaded,
        step,
        back,
        reason,
        round,
        { skip, before: [rejected] },
      );
      return { round, target };
    }
    await db.batch([
      rejected,
      asStatement(addEvent(orm, card.seq, { ...event, ev: "escalate", round })),
      asStatement(
        addLog(
          orm,
          personLog(
            card.seq,
            at,
            me,
            `流程「${step.name}」不同意，退回已到上限 ${max} 次，升級找人：${reason}`,
          ),
        ),
      ),
    ]);
    await notify(
      ctx,
      me,
      card,
      await whoIds(ctx, card, back.escalate),
      `[需確認] ${cardKey(card)}「${step.name}」退回超過上限（${max} 次），要你決定。\n選項：\n- 再給一次\n- 放行（寫原因）\n- 整張停掉`,
      `flowv2_escalate_${card.seq}_${step.id}_${condition.id}_${round}`,
    );
    return { round, target: null };
  }
  const nameIn = ({ flow }: LoadedFlow, id: string) =>
    flow.steps.find((step) => step.id === id)?.name || id;

  /** 標完成時缺件：照設定退回上一步，或轉給專案負責人。回一句給標的人看 */
  async function handleMissing(
    ctx: Scope,
    me: Person,
    card: Card,
    loaded: LoadedNewFlow,
    step: Step,
    current: CardStep,
    condition: RequireState | CheckState,
  ) {
    const { id, missing, onMissing } = condition;
    const reason = `缺件：${missing.join("、")}`;
    if (onMissing === "back") {
      // 跟這一步的退回共用次數
      const [shared] = conditionsOf(current, "judge", "review", "approve");
      const { target } = await reject(
        ctx,
        me,
        card,
        loaded,
        step,
        shared ?? {
          id,
          back: DEFAULT_BACK,
          backCount: current.backCount?.[id] || 0,
        },
        reason,
      );
      return target
        ? `已退回到「${nameIn(loaded, target.to)}」`
        : "退回超過上限，已升級找人";
    }
    await addLog(
      orm,
      personLog(
        card.seq,
        nowIso(),
        me,
        `流程「${step.name}」${reason}，轉給專案負責人`,
      ),
    );
    await notify(
      ctx,
      me,
      card,
      await leadsOf(ctx, card.project),
      `[需確認] ${cardKey(card)}「${step.name}」${reason}，要你處理。\n選項：\n- 補交後再標完成\n- 退回上一步\n- 先停下這張卡`,
      `flowv2_missing_${card.seq}_${step.id}_${id}_${missing.join("_")}`,
    );
    return "已轉給專案負責人";
  }

  /** 審查有結果了：通過就往下走，退件就計次、照設定退回。作者另外會收到審查的通知 */
  async function reviewed({
    c: card,
    stepId,
    pass,
    reason,
    me,
    ctx,
    authorId,
  }: {
    c: Card;
    stepId: string;
    pass: boolean;
    reason: string;
    me: Person;
    ctx: Scope;
    authorId: string;
  }) {
    const loaded = await load(card, ctx);
    if (!loaded.flow || !isNewFlow(loaded)) return null;
    if (pass) {
      await after(card, ctx, me);
      return null;
    }
    const step = loaded.flow.steps.find(({ id }) => id === stepId);
    if (!isV2(step)) return null;
    const steps = await stepsOf(card, ctx, loaded, me);
    const current = steps.find((item) => item.stepId === stepId);
    const [condition] = current ? conditionsOf(current, "review") : [];
    if (!condition || condition.state === "escalated") return null;
    const { round, target } = await reject(
      ctx,
      me,
      card,
      loaded,
      step,
      condition,
      reason,
      [authorId],
    );
    await syncFlow(card.seq, ctx);
    return {
      text: target
        ? `流程退回到「${nameIn(loaded, target.to)}」（第 ${round} 次）`
        : "退回超過上限，已找人決定",
    };
  }
  return { sendBack, reject, handleMissing, reviewed };
}
export type FlowSendBack = ReturnType<typeof flowSendBack>;
