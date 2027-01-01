// 做完要過的條件，照順序一條一條算：要先符合、要交、檢查項目、要審查、要人同意，最後是平台保護
import type { StepEvent } from "../flow-card-types.ts";
import type {
  GateState,
  JudgeState,
  PassState,
  ReviewState,
} from "../flow-condition-types.ts";
import { computeJudge } from "./flow-judge.ts";
import { autoState } from "./flow-progress.ts";
import { isV2 } from "../flow-rules.ts";
import {
  approveState,
  protectState,
  waivedApproval,
} from "./flow-state-approve.ts";
import {
  backState,
  escalationOf,
  markOf,
  rejectsOf,
  releasedBy,
  type StateContext,
} from "./flow-state-context.ts";
import type { GatedBase, StepFacts } from "./flow-state-facts.ts";
import { checkState } from "./flow-state-items.ts";
import type {
  GateCondition,
  JudgeCondition,
  PassCondition,
  ReviewCondition,
} from "../flow-types.ts";

export const hasPassed = ({ state }: PassState) =>
  state === "passed" || state === "released";

/** 流程轉手之前最早的負責人；負責人會跟著流程轉給 AI */
const firstOwner = ({ events }: StateContext) =>
  events.find((event) => event.ev === "ask" && event.condition_id === "owner")
    ?.reason;

// ---------- 要先符合 ----------
/** 看那一步現在的狀態；沒過就不能標完成，人可以寫原因放行 */
function gateState(
  condition: GateCondition,
  { step, depsOk, markDone, stop }: StepFacts,
  context: StateContext,
): GateState {
  const { byId, dead, states, events, resets, me, may, ownerId } = context;
  const { id, fact, step: targetId } = condition;
  const target = byId.get(targetId);
  const auto = isV2(target) ? target.auto : undefined;
  const isRunning =
    !!target && !states.get(targetId)?.notRun && !dead.has(targetId);
  const isMet = () => {
    if (!isRunning) return false;
    if (fact === "auto")
      return !!auto && autoState(target, events, resets).state === "ok";
    const resetAt = resets.at.get(targetId) || null;
    return !!context.reviewOnly?.(target, markOf(context, targetId), resetAt);
  };
  const ok = isMet();
  const escalation = escalationOf(context, step.id, id);
  const isReleased = escalation?.ev === "release";
  const isOwner =
    me?.kind === "human" &&
    (!!may.manage ||
      (!!ownerId && me.id === ownerId) ||
      me.id === firstOwner(context));
  return {
    id,
    type: "gate",
    fact,
    kind: fact === "auto" && auto?.type === "trigger" ? "trigger" : fact,
    step: targetId,
    stepName: target?.name || "（已刪掉的步驟）",
    state: ok ? "passed" : isReleased ? "released" : "missing",
    ...releasedBy(escalation, context),
    ...(!isRunning ? { notRun: true } : {}),
    canRelease: !ok && !isReleased && depsOk && !markDone && !stop && isOwner,
  };
}

// ---------- 檢查項目、要審查 ----------
function judgeState(
  condition: JudgeCondition,
  base: GatedBase<"judge">,
  escalation: StepEvent | null,
  previous: PassState[],
  facts: StepFacts,
  context: StateContext,
): JudgeState {
  const { step, mark, stop, isReady } = facts;
  const { events, isLive, me, may, ownerId } = context;
  const reporters = events
    .filter(
      (event) =>
        event.step_id === step.id && event.ev === "report" && isLive(event),
    )
    .map((event) => event.by_id);
  const doers = [
    ...new Set([firstOwner(context) || ownerId, mark?.by_id, ...reporters]),
  ].flatMap((id) => id || []);
  const { ai, human } = condition.judge;
  const view = computeJudge({
    stepId: step.id,
    condition,
    events,
    isLive,
    aiPool: context.aiEligible(ai || null).filter((id) => !doers.includes(id)),
    humanPool: human ? context.eligible(human) : [],
    doers: new Set(me && may.own?.(step) ? [me.id] : []),
    // 檢查項目一起開，不用一條一條等
    open:
      facts.canPass &&
      !stop &&
      previous.every((state) => state.type === "judge" || hasPassed(state)),
    selfOpen: isReady && !stop,
    nameOf: context.nameOf,
    me,
    manager: !!may.manage,
    escalation,
    presence: context.judgePresence,
    now: context.now,
  });
  return {
    ...base,
    ...view,
    canEscalate: escalation?.ev === "escalate" && may.escalate(base.back),
    asOverride: view.turn === "human" && !!view.ai,
    doers,
  };
}

function reviewState(
  base: GatedBase<"review">,
  escalation: StepEvent | null,
  isTurn: boolean,
  { step, mark }: StepFacts,
  { review, resets, may }: StateContext,
): ReviewState {
  const result = review(step, mark, resets.at.get(step.id) || null);
  const stateOf = (): ReviewState["state"] => {
    if (escalation?.ev === "release") return "released";
    if (escalation?.ev === "escalate") return "escalated";
    return isTurn || result === "passed" ? result : "waiting";
  };
  return {
    ...base,
    state: stateOf(),
    note: "審查照舊送審（aigile_review_request），審查者回覆；AI 可以審查",
    canDecide: false,
    canEscalate: escalation?.ev === "escalate" && may.escalate(base.back),
  };
}

// ---------- 全部 ----------
function baseOf<
  Condition extends Exclude<PassCondition, GateCondition | { type: "check" }>,
>(
  condition: Condition,
  escalation: StepEvent | null,
  { step }: StepFacts,
  context: StateContext,
): GatedBase<Condition["type"]> {
  const { id, type } = condition;
  const { back, backCount } = backState(
    context,
    step,
    id,
    "back" in condition ? condition : null,
  );
  return {
    id,
    type,
    back,
    backCount,
    round: backCount,
    rejects: rejectsOf(context, step.id, id),
    ...releasedBy(escalation, context),
  };
}

export function passStates(
  facts: StepFacts,
  context: StateContext,
): PassState[] {
  const { step, depsOk, markDone } = facts;
  const states: PassState[] = [];

  const stateOf = (condition: PassCondition): PassState => {
    if (condition.type === "gate") return gateState(condition, facts, context);
    if (condition.type === "check") {
      const canReport =
        depsOk && !markDone && !step.auto && !!context.may.report(step);
      return checkState(
        condition,
        step.id,
        facts.shaBefore,
        canReport,
        context,
      );
    }
    const isTurn = facts.canPass && states.every(hasPassed);
    const escalation = escalationOf(context, step.id, condition.id);
    if (condition.type === "judge") {
      const base = baseOf(condition, escalation, facts, context);
      return judgeState(condition, base, escalation, states, facts, context);
    }
    if (condition.type === "review") {
      const base = baseOf<ReviewCondition>(
        condition,
        escalation,
        facts,
        context,
      );
      return reviewState(base, escalation, isTurn, facts, context);
    }
    const base = baseOf(condition, escalation, facts, context);
    return facts.isWaived && context.waiveExplicitApprove(step)
      ? waivedApproval(condition, base)
      : approveState(condition, base, escalation, isTurn, facts, context);
  };
  for (const condition of step.conditions.pass) states.push(stateOf(condition));
  if (facts.isProtected) states.push(protectState(facts, context));
  return states;
}
