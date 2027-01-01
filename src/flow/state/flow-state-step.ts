// 把一步的條件、做法、自動執行合起來，算出這一步整體走到哪
import type {
  AutoProgress,
  AutoState,
  StepPhase,
  StepState,
} from "../flow-card-types.ts";
import type { PassState } from "../flow-condition-types.ts";
import { backCounts, parseValue } from "./flow-progress.ts";
import {
  backState,
  handledBy,
  type StateContext,
} from "./flow-state-context.ts";
import { stepFacts, type StepFacts } from "./flow-state-facts.ts";
import { hasPassed, passStates } from "./flow-state-pass.ts";
import type { AutoStep, NewStep } from "../flow-types.ts";

const MAX_HISTORY = 50;

/** 只有收件、沒有別的條件的步驟，需求鎖版就算完成 */
const isIntakeOnly = (step: NewStep) => {
  const { before, pass } = step.conditions;
  return (
    step.action === "custom" &&
    step.scope === "card" &&
    step.completion === "manual" &&
    !step.review &&
    !step.approval?.required &&
    !step.notes &&
    !before.length &&
    !pass.length &&
    step.actions?.length === 1 &&
    step.actions[0].type === "intake"
  );
};
function isDone(facts: StepFacts, pass: PassState[]) {
  const { step, depsOk, beforeOk, actionsOk, markDone, stop } = facts;
  if (step.auto) return depsOk && markDone;
  // 要先符合的在標完成時查過；標完成之後那一步再變，不回頭擋
  const allPassed = pass.every(
    (state) => hasPassed(state) || (state.type === "gate" && markDone),
  );
  if (!allPassed || !beforeOk || !actionsOk) return false;
  if (markDone) return true;
  const isLockedIntake = isIntakeOnly(step) && !stop;
  const isApproved = facts.gateOnly && pass.length > 0;
  return depsOk && (isLockedIntake || isApproved);
}
function phaseOf(facts: StepFacts, done: boolean): StepPhase {
  if (facts.stop) return "pass";
  if (facts.mark?.status === "skipped" || done) return "done";
  if (!facts.beforeOk) return "before";
  const isAtGate = facts.gateOnly && facts.depsOk && facts.actionsOk;
  return facts.markDone || isAtGate ? "pass" : "doing";
}

/** 退回之前的回報、判定、同意 */
const historyOf = (
  step: NewStep,
  { events, isLive, nameOf }: StateContext,
): object[] =>
  events
    .filter(
      (event) =>
        event.step_id === step.id &&
        ["report", "judge", "approve", "reject"].includes(event.ev) &&
        !isLive(event),
    )
    .slice(-MAX_HISTORY)
    .map((event) => ({
      ev: event.ev,
      conditionId: event.condition_id,
      ...(event.ev === "report" ? { item: parseValue(event.value) } : {}),
      ...(event.ev === "judge" ? { judge: parseValue(event.value) } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
      by: nameOf(event.by_id),
      at: event.at,
      void: true,
    }));

function autoView(
  setting: AutoStep,
  progress: AutoProgress,
  { isReady, stop }: StepFacts,
  { eligible, me, may }: StateContext,
): AutoState {
  const { state, tries, gen, run, at, result, link, failKind, reason } =
    progress;
  const deciders = eligible([setting.fail]);
  const open = isReady && !stop;
  const refOf = () => {
    if (setting.type === "api") return setting.conn;
    return setting.type === "script" ? setting.script : undefined;
  };
  return {
    type: setting.type,
    ref: refOf(),
    reply: setting.type === "api" ? setting.reply : undefined,
    state,
    tries,
    maxTries: 1 + setting.retry,
    gen,
    run,
    open,
    at,
    ...(result ? { result } : {}),
    ...(link ? { link } : {}),
    ...(failKind ? { failKind } : {}),
    ...(reason ? { reason } : {}),
    fail: setting.fail,
    deciders,
    canDecide:
      state === "failed" &&
      open &&
      me?.kind === "human" &&
      (deciders.includes(me.id) || !!may.manage),
  };
}

export function workState(
  step: NewStep,
  depsOk: boolean,
  context: StateContext,
): StepState {
  const facts = stepFacts(step, depsOk, context);
  const { stop, mark, before, actions, auto } = facts;
  const pass = passStates(facts, context);
  const done = isDone(facts, pass);
  const phase = phaseOf(facts, done);
  const held = pass.find((state) => state.type === "protect")?.held;
  const statusOf = (): StepState["status"] => {
    if (stop || held) return "stuck";
    if (mark?.status === "skipped") return "skipped";
    if (done) return "done";
    return phase === "pass" ? "review" : null;
  };
  const backCount = Object.fromEntries(
    pass.flatMap((state) =>
      "backCount" in state && state.backCount
        ? [[state.id, state.backCount]]
        : [],
    ),
  );
  const shared = step.conditions.back && {
    ...backState(context, step, null, null).back,
    count: backCounts(context.events, step.id).rounds,
  };
  const history = historyOf(step, context);
  return {
    status: statusOf(),
    phase,
    when: step.when,
    conditions: [...before, ...pass],
    ...(actions.length ? { actions } : {}),
    backCount,
    ...(step.text ? { text: step.text } : {}),
    ...(shared ? { back: shared } : {}),
    escalated: pass.find(({ state }) => state === "escalated")?.id || null,
    ...(stop ? { stopped: handledBy(stop, context) } : {}),
    ...(held ? { held } : {}),
    ...(history.length ? { history } : {}),
    mark: !!mark,
    ...(facts.gateOnly ? { noDoer: true } : {}),
    ...(step.auto && auto
      ? { auto: autoView(step.auto, auto, facts, context) }
      : {}),
  };
}
