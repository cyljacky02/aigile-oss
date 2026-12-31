// 一步的條件要用到的事實：輪到了沒、標完成沒、停掉沒、要不要先標完成、平台保護同意了沒
import type {
  AutoProgress,
  Handled,
  StepEvent,
  StepMark,
  TodoState,
} from "./flow-card-types.ts";
import type {
  BackState,
  Protection,
  RequireState,
} from "./flow-condition-types.ts";
import { autoState, NOTICES } from "./flow-progress.ts";
import { computeActions } from "./flow-qa.js";
import { ancestors, descendants } from "./flow-rules.ts";
import { ownersOf } from "./flow-select.ts";
import { protectionOf } from "./flow-state-approve.ts";
import {
  escalationOf,
  markOf,
  type StateContext,
} from "./flow-state-context.ts";
import { handedBefore, requireState } from "./flow-state-items.ts";
import type { NewStep } from "./flow-types.ts";

/** 可以退回的條件都有的部分 */
export interface GatedBase<Type extends string> extends BackState {
  id: string;
  type: Type;
  round: number;
  released?: Handled;
}
export interface StepFacts {
  step: NewStep;
  /** 前面的步驟都過了 */
  depsOk: boolean;
  /** 前面都過，開始前要有的也有了 */
  isReady: boolean;
  before: RequireState[];
  beforeOk: boolean;
  actions: TodoState[];
  actionsOk: boolean;
  /** 前面交的版本 */
  shaBefore: string | null;
  mark: StepMark | null;
  /** 標了完成；自動步驟是跑成功或放行 */
  markDone: boolean;
  auto: AutoProgress | null;
  /** 有人把整張停掉 */
  stop: StepEvent | null;
  /** 做的人就是同意的人，不用先標完成 */
  gateOnly: boolean;
  /** 前面、開始前、做法都好了，也標了完成（或不用標）：後面的條件可以開始 */
  canPass: boolean;
  isProtected: boolean;
  /** 專案設定不用先問平台保護 */
  isWaived: boolean;
  protection: Protection | null;
}

/** 後面的步驟有人動過了；平台發的通知不算 */
function isLaterTouched(step: NewStep, context: StateContext) {
  const { flow, events, isLive } = context;
  const isMove = (event: StepEvent) =>
    event.ev !== "assign" && !NOTICES.has(event.ev) && isLive(event);
  return [...descendants(flow, step.id)].some(
    (id) =>
      markOf(context, id) ||
      events.some((event) => event.step_id === id && isMove(event)),
  );
}

/** 做的人全部都在同意名單裡。比的是人：「@小王 做」「@專案負責人 同意」是同一個人也算 */
function doersApprove(
  step: NewStep,
  { eligible, aiEligible }: StateContext,
): boolean {
  const owners = ownersOf(step);
  const doers = eligible(owners);
  if (!doers.length || aiEligible(owners).length) return false;
  const approvers = step.conditions.pass.flatMap((condition) =>
    condition.type === "approve" ? eligible(condition.who) : [],
  );
  return doers.every((id) => approvers.includes(id));
}
function isGateOnly(
  step: NewStep,
  protection: Protection | null,
  context: StateContext,
) {
  const has = (type: string) =>
    step.conditions.pass.some((condition) => condition.type === type);
  return (
    has("approve") &&
    !has("check") &&
    !has("review") &&
    !protection &&
    // 打字版做的人是別人時，要他先標完成
    (!step.text || doersApprove(step, context))
  );
}

function stopOf(step: NewStep, context: StateContext) {
  const ids = [...step.conditions.pass, ...(step.actions || [])].map(
    ({ id }) => id,
  );
  for (const id of [...ids, "sys"]) {
    const escalation = escalationOf(context, step.id, id);
    if (escalation?.ev === "stop") return escalation;
  }
  return null;
}

export function stepFacts(
  step: NewStep,
  depsOk: boolean,
  context: StateContext,
): StepFacts {
  const { flow, events, resets } = context;
  const mark = markOf(context, step.id);
  const handed = handedBefore(ancestors(flow, step.id), context);
  const before = step.conditions.before.map((condition) =>
    requireState(condition, handed, context),
  );
  const beforeOk = before.every(({ state }) => state === "passed");
  const isReady = depsOk && beforeOk;
  const auto = step.auto ? autoState(step, events, resets) : null;
  const markDone = auto
    ? auto.state === "ok" || auto.state === "released"
    : mark?.status === "done";
  const stop = stopOf(step, context);

  const actions: TodoState[] = computeActions({
    step,
    events,
    resets,
    live: context.isLive,
    eligible: context.eligible,
    who: context.nameOf,
    me: context.me,
    may: context.may,
    open: isReady && !mark && !stop,
    stopped: !!stop,
    laterTouched: isLaterTouched(step, context),
    delegations: context.delegations,
  });
  const actionsOk = actions.every(({ state }) => state === "done");
  const { kind, protection } = protectionOf(step, depsOk, context);
  const gateOnly = isGateOnly(step, protection, context);
  return {
    step,
    depsOk,
    isReady,
    before,
    beforeOk,
    actions,
    actionsOk,
    shaBefore: handed.sha,
    mark,
    markDone,
    auto,
    stop,
    gateOnly,
    canPass: isReady && actionsOk && (markDone || gateOnly),
    isProtected: kind === "required",
    isWaived: kind === "waived",
    protection,
  };
}
