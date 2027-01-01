// 要人同意，和平台保護（提交、推主分支、遷移、部署要先同意）：誰同意了、還差誰、看的人能不能按
import type { Seats, StepEvent, Vote } from "../flow-card-types.ts";
import type {
  ApproveState,
  ProtectState,
  Protection,
} from "../flow-condition-types.ts";
import {
  approvalActors,
  approvalEvent,
  approvalSeats,
} from "../cards/flow-seats.ts";
import { parseValue, protectSha, wantsSha } from "./flow-progress.ts";
import { PROTECT_ACTIONS } from "../flow-rules.ts";
import {
  backState,
  conditionEvents,
  handledBy,
  rejectsOf,
  type StateContext,
} from "./flow-state-context.ts";
import type { GatedBase, StepFacts } from "./flow-state-facts.ts";
import type { ApproveCondition, NewStep } from "../flow-types.ts";

const liveOf = (
  kinds: string[],
  stepId: string,
  conditionId: string,
  context: StateContext,
) =>
  conditionEvents(context, stepId, conditionId).filter(
    (event) => kinds.includes(event.ev) && context.isLive(event),
  );
/** 轉交給別人按的；接手的人已經不在專案就不算 */
const transfersOf = (
  stepId: string,
  conditionId: string,
  context: StateContext,
) =>
  liveOf(["transfer"], stepId, conditionId, context).filter((event) => {
    const { toId } = parseValue<{ toId: string }>(event.value);
    return !!toId && context.isActiveHuman(toId);
  });

// ---------- 要人同意 ----------
/** 每個名額第一次的同意；key 是名額的本人，代理按的算本人的 */
function votesOf(
  pool: string[],
  approvals: StepEvent[],
  protection: Protection | null,
  { nameOf }: StateContext,
): Vote[] {
  const votes = new Map<string, Vote>();
  const add = (principal: string, vote: Vote) => {
    if (pool.includes(principal) && !votes.has(principal))
      votes.set(principal, vote);
  };
  for (const event of approvals) {
    const { onBehalf }: Pick<Vote, "onBehalf"> = approvalEvent(event.value);
    // 從訊息上按的，記那則回覆
    const { messageId } = parseValue<Vote>(event.value);
    add(onBehalf || event.by_id, {
      ...nameOf(event.by_id),
      at: event.at,
      ...(onBehalf ? { onBehalf } : {}),
      ...(messageId ? { messageId } : {}),
    });
  }
  // 同一個人不用在平台保護和這裡各按一次
  if (protection?.done)
    for (const vote of protection.by)
      add(vote.onBehalf || vote.participantId, { ...vote, via: "protect" });
  return [...votes.values()];
}

const settingOf = ({ who, mode, count }: ApproveCondition) => ({
  who,
  mode,
  ...(count ? { count } : {}),
});
/** 專案設定不用先問 */
export const waivedApproval = (
  condition: ApproveCondition,
  base: GatedBase<"approve">,
): ApproveState => ({
  ...base,
  state: "passed",
  ...settingOf(condition),
  need: 1,
  have: 0,
  by: [],
  eligible: [],
  choices: [],
  pending: [],
  open: false,
  canDecide: false,
  canEscalate: false,
  waived: true,
  note: "依專案設定不用先問",
});

function votesNeeded({ mode, count }: ApproveCondition, poolSize: number) {
  if (mode === "all") return Math.max(1, poolSize);
  return mode === "count" ? (count ?? 1) : 1;
}
export function approveState(
  condition: ApproveCondition,
  base: GatedBase<"approve">,
  escalation: StepEvent | null,
  isTurn: boolean,
  { step, protection }: StepFacts,
  context: StateContext,
): ApproveState {
  const { me, may, nameOf, delegations } = context;
  const pool = context.eligible(condition.who);
  const approvals = liveOf(["approve"], step.id, condition.id, context);
  const actors = approvalActors(
    pool,
    transfersOf(step.id, condition.id, context),
    delegations,
  );
  const by = votesOf(pool, approvals, protection, context);
  const seats: Seats = approvalSeats(actors, by, me, nameOf);
  const need = votesNeeded(condition, pool.length);
  const stateOf = (): ApproveState["state"] => {
    if (escalation?.ev === "release") return "released";
    if (escalation?.ev === "escalate") return "escalated";
    return by.length >= need ? "passed" : "waiting";
  };
  const state = stateOf();
  const open = state === "waiting" && isTurn;
  return {
    ...base,
    state,
    ...settingOf(condition),
    need,
    have: by.length,
    by,
    ...seats,
    open,
    ...(pool.length < need ? { warning: "能點頭的人不夠" } : {}),
    canDecide: open && me?.kind === "human" && seats.choices.length > 0,
    canEscalate: escalation?.ev === "escalate" && may.escalate(base.back),
  };
}

// ---------- 平台保護 ----------
export type ProtectionRule =
  | { kind: "none" | "waived"; protection: null }
  | { kind: "required"; protection: Protection | null };
export function protectionOf(
  step: NewStep,
  depsOk: boolean,
  { protect, protectionWaived, nameOf }: StateContext,
): ProtectionRule {
  if (!PROTECT_ACTIONS.has(step.action))
    return { kind: "none", protection: null };
  if (protectionWaived(step)) return { kind: "waived", protection: null };
  const saved = protect(step);
  // 還沒輪到提交，先問的、先同意的都不算
  const isEarly = saved && step.action === "commit" && !depsOk;
  const protection = isEarly
    ? {
        ...saved,
        have: 0,
        done: false,
        by: [],
        asked: false,
        messageId: null,
        missing: (saved.eligible || []).slice(0, 10).map((id) => nameOf(id)),
      }
    : saved;
  return { kind: "required", protection };
}

/** 先同意才動手。不同意可以退回前一步、先擋著或停掉；先擋著不作廢已經過的 */
export function protectState(
  facts: StepFacts,
  context: StateContext,
): ProtectState {
  const { step, protection, isReady, mark, markDone, stop } = facts;
  const { flow, events, resets, may } = context;
  const sha = protectSha(flow, step, events, resets.seq);
  const isWaiting = !!protection && !protection.done;
  // 沒有要交版本、前面也沒交過的，直接交在這裡
  const canReportSha =
    isWaiting &&
    isReady &&
    !markDone &&
    !stop &&
    !wantsSha(step) &&
    may.report(step);
  return {
    id: "sys",
    type: "protect",
    locked: true,
    label: "平台保護",
    state: isWaiting ? "waiting" : "passed",
    ...(sha ? { sha } : {}),
    ...(canReportSha ? { canReportSha } : {}),
    ...(protection
      ? approvalOf(
          protection,
          isWaiting && isReady && facts.actionsOk && !mark && !stop,
          facts,
          context,
        )
      : { approval: null, note: "這個流程這一步不用人同意" }),
  };
}
function approvalOf(
  protection: Protection,
  open: boolean,
  { step, depsOk, mark, stop }: StepFacts,
  context: StateContext,
) {
  const { me, may, nameOf, delegations } = context;
  const actors = approvalActors(
    protection.eligible || [],
    transfersOf(step.id, "sys", context),
    delegations,
    { protectedStep: true },
  );
  const votes = protection.by || [];
  const seats: Seats = approvalSeats(actors, votes, me, nameOf);
  const lastHold = liveOf(["hold", "unhold"], step.id, "sys", context).at(-1);
  const held =
    open && lastHold?.ev === "hold" ? handledBy(lastHold, context) : null;
  const isPerson = me?.kind === "human";
  const canAct = open && isPerson && (seats.choices.length > 0 || !!may.manage);
  // 標完成之前，同意的人自己可以撤回提交的同意
  const canWithdraw =
    step.action === "commit" &&
    !mark &&
    depsOk &&
    !stop &&
    isPerson &&
    votes.some(({ participantId }) => participantId === me.id);
  const { back, backCount } = backState(context, step, "sys", null);
  return {
    approval: { ...protection, missing: seats.pending },
    ...seats,
    open,
    back: { ...back, to: "prev" },
    backCount,
    rejects: rejectsOf(context, step.id, "sys"),
    held,
    canDecide: canAct && !held,
    canUnhold: canAct && !!held,
    ...(canWithdraw ? { canWithdraw } : {}),
  };
}
