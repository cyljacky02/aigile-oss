// 算一張卡每一步狀態時共用的：呼叫的人給什麼，和先整理好的事件、標記、選過的答案
import type {
  CardSize,
  CardViewer,
  Choice,
  Delegations,
  Handled,
  LockedVersion,
  NameOf,
  Resets,
  StepEvent,
  StepMark,
  StepState,
} from "../flow-card-types.ts";
import type { BackState, Protection } from "../flow-condition-types.ts";
import { backOf, limitOf } from "./flow-back.ts";
import type { JudgePresence } from "./flow-judge-calls.ts";
import {
  backCounts,
  choicesOf,
  isLiveIn,
  lastEscalation,
  resetsOf,
} from "./flow-progress.ts";
import { lockedVersions } from "../questions/flow-questions-state.ts";
import type { Back, Flow, NewStep, Step, Who } from "../flow-types.ts";

/** 看的人可以做什麼 */
export interface Permissions {
  /** 這一步是他做的 */
  own?(step: Step): boolean;
  /** 能交東西、標完成 */
  report(step: Step): boolean;
  /** 退回超過上限時能決定怎麼辦 */
  escalate(back: Back): boolean;
  /** 專案負責人 */
  manage: boolean;
}
export type ReviewResult = "passed" | "rejected" | "waiting";
/** flow-card-state.ts 給的 */
export interface StateInput {
  /** 卡片鎖的那一版 */
  flow: Pick<Flow, "steps">;
  marks: StepMark[];
  /** 照 seq 排好 */
  events: StepEvent[];
  size: Partial<CardSize> | null | undefined;
  /** 不用審也算 passed */
  review(
    step: Step,
    mark: StepMark | null,
    resetAt: string | null,
  ): ReviewResult;
  /** 真的審過才算 */
  reviewOnly?:
    | ((step: Step, mark: StepMark | null, resetAt: string | null) => boolean)
    | null;
  diffDone(sha: string | null): boolean;
  /** 上傳過的程式比較，每份的第一個是版本 */
  diffVersions?: string[][];
  protect(step: Step): Protection | null;
  /** 專案設定這個動作不用先問 */
  protectionWaived?(step: Step): boolean;
  /** 流程裡「要人同意」的條件也一起不用問 */
  waiveExplicitApprove?(step: Step): boolean;
  /** 名單裡現在能按的人類 */
  eligible(who: Who[]): string[];
  /** 名單裡現在能用的 AI；null 是專案裡全部 */
  aiEligible?(who: Who[] | null): string[];
  /** 叫不醒的原因：不在了、登入過期 */
  aiDown?(id: string): "gone" | "token" | null;
  judgePresence?(id: string): JudgePresence;
  delegations?: Delegations;
  isActiveHuman?(id: string): boolean;
  now?: number;
  ownerId?: string | null;
  nameOf: NameOf;
  me: CardViewer;
  may: Permissions;
  /** 舊格式的步驟做完沒 */
  oldClosed?(id: string): boolean;
}

export interface StateContext extends Required<
  Omit<StateInput, "size" | "judgePresence">
> {
  judgePresence: StateInput["judgePresence"];
  size: CardSize;
  byId: Map<string, Step>;
  resets: Resets;
  isLive(event: StepEvent): boolean;
  choices: Map<string, Choice>;
  versions: LockedVersion[];
  /** 過了的：完成、跳過、這張卡不走 */
  closed: Set<string>;
  /** 決策點沒選到的 */
  dead: Set<string>;
  /** 已經算好的步驟 */
  states: Map<string, StepState>;
}

export function stateContext(input: StateInput): StateContext {
  const { flow, events, nameOf, size } = input;
  const resets = resetsOf(events);
  const isLive = isLiveIn(resets.seq);
  return {
    ...input,
    reviewOnly: input.reviewOnly ?? null,
    diffVersions: input.diffVersions ?? [],
    protectionWaived: input.protectionWaived ?? (() => false),
    waiveExplicitApprove: input.waiveExplicitApprove ?? (() => false),
    aiEligible: input.aiEligible ?? (() => []),
    aiDown: input.aiDown ?? (() => null),
    judgePresence: input.judgePresence,
    delegations: input.delegations ?? {},
    isActiveHuman: input.isActiveHuman ?? (() => true),
    now: input.now ?? Date.now(),
    ownerId: input.ownerId ?? null,
    oldClosed: input.oldClosed ?? (() => false),
    size: {
      size: size?.size === "minor" ? "minor" : "major",
      touchesDb: !!size?.touchesDb,
    },
    byId: new Map(flow.steps.map((step) => [step.id, step])),
    resets,
    isLive,
    choices: choicesOf(flow, events, resets),
    versions: lockedVersions(events, isLive, nameOf),
    closed: new Set(),
    dead: new Set(),
    states: new Map(),
  };
}

/** 完成或跳過的標記；退回、換版作廢的不算 */
export function markOf(
  { marks, resets }: StateContext,
  stepId: string,
): StepMark | null {
  const mark = marks.find((item) => item.step_id === stepId);
  const resetAt = resets.at.get(stepId);
  if (!mark || (resetAt !== undefined && mark.at <= resetAt)) return null;
  return mark;
}
export const escalationOf = (
  { events, resets }: StateContext,
  stepId: string,
  conditionId: string,
) => lastEscalation(events, stepId, conditionId, resets);

export const handledBy = (
  event: StepEvent,
  { nameOf }: StateContext,
): Handled => ({
  by: nameOf(event.by_id),
  at: event.at,
  reason: event.reason || "",
});
export const releasedBy = (
  escalation: StepEvent | null,
  context: StateContext,
) =>
  escalation?.ev === "release"
    ? { released: handledBy(escalation, context) }
    : {};

/** 一個條件的事件，含作廢的 */
export const conditionEvents = (
  { events }: StateContext,
  stepId: string,
  conditionId: string,
) =>
  events.filter(
    (event) => event.step_id === stepId && event.condition_id === conditionId,
  );

/** 退回的設定和次數。整步共用一個退回時，次數也共用 */
export function backState(
  context: StateContext,
  step: NewStep,
  conditionId: string | null,
  condition: { back?: Back } | null,
): Omit<BackState, "rejects"> {
  const back = backOf(step, condition);
  const { rounds, retries } = backCounts(
    context.events,
    step.id,
    step.conditions.back ? null : conditionId,
  );
  return {
    back: {
      ...back,
      max: limitOf(back.max, retries),
      ...(retries ? { baseMax: back.max } : {}),
    },
    backCount: rounds,
  };
}
export const rejectsOf = (
  context: StateContext,
  stepId: string,
  conditionId: string,
): BackState["rejects"] =>
  conditionEvents(context, stepId, conditionId)
    .filter((event) => event.ev === "reject")
    .map((event) => ({ ...handledBy(event, context), round: event.round }));
