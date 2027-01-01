// 卡片上正在走的一步，有人在做或在審的那幾種句子，和各種句子共用的欄位。其他句子見 flow-status-line.ts
import type { CardStep, PersonRef, StepEvent } from "../flow-card-types.ts";
import type { BackState } from "../flow-condition-types.ts";
import { parseValue } from "./flow-progress.ts";
import type { HandInItem } from "../flow-types.ts";

export type LineKind =
  | "notStarted"
  | "doing"
  | "redo"
  | "aiJudging"
  | "tick"
  | "approve"
  | "overLimit"
  | "missing"
  | "choose"
  | "autoRunning"
  | "autoFailed"
  | "autoOffline"
  | "held"
  | "stopped";
/** kind 之外的欄位，有才帶 */
export interface LineDetails {
  /** 同一種 kind 裡再分：同意、回答、送審、自己確認…… */
  act?: string;
  /** 在等誰 */
  waits?: string[];
  /** 還不知道是誰時，哪個角色做 */
  role?: string;
  /** 等人同意時，做這一步的人 */
  doers?: string[];
  round?: number | null;
  max?: number | null;
  reason?: string | null;
  item?: string | null;
  items?: Pick<HandInItem, "key" | "label">[];
  /** AI 判的、建議的 */
  ai?: { result: string | null; by: string | null };
  stoppedBy?: string | null;
  launcher?: string | null;
}
export interface StepLine extends LineDetails {
  kind: LineKind;
}
/** 做這一步的人；還沒指定給誰時是角色 */
export interface Doers {
  ids: string[];
  role: string | null;
}
export interface StatusInput {
  steps: CardStep[];
  /** 依 seq 排好 */
  events?: StepEvent[];
  /** 有人接單，或流程有人動過 */
  started?: boolean;
  /** 卡片負責人 */
  ownerId?: string | null;
  doers(step: CardStep): Doers;
  /** 退回超過上限時找誰 */
  escalators(back: BackState["back"] | CardStep["back"]): string[];
  review?: {
    state: string;
    reviewers?: { participantId: string; result?: string | null }[];
  } | null;
  /** 專案負責人 */
  leads?: string[];
  isHuman?(id: string): boolean;
}
export type StatusContext = Required<StatusInput>;

export const cut = (text: string | null | undefined) =>
  text ? String(text).slice(0, 200) : null;
export const idsOf = (people: (string | PersonRef)[] = []) => [
  ...new Set(
    people
      .map((person) =>
        typeof person === "string" ? person : person.participantId,
      )
      .filter(Boolean),
  ),
];
export const idOf = (person: PersonRef | undefined) =>
  person?.participantId || null;

/** 退回、換版時記的步驟 */
interface BackValue {
  from: string;
  to: string;
  /** 好幾步同時做的，退回時一起退 */
  tos: string[];
  range: string[];
}
const backValueOf = (event: StepEvent) => parseValue<BackValue>(event.value);
/** 最後一次讓這一步重來的事 */
export const lastBackOf = (
  events: StepEvent[],
  step: CardStep,
  kinds: string[],
) =>
  events.findLast(
    (event) =>
      kinds.includes(event.ev) &&
      backValueOf(event).range?.includes(step.stepId),
  );

// ---------- 有人在做 ----------
export function doing(
  context: StatusContext,
  step: CardStep,
  act?: string,
): StepLine {
  const { ids, role } = context.doers(step);
  const who = {
    waits: idsOf(ids),
    ...(!ids.length && role ? { role } : {}),
  };
  if (act) return { kind: "doing", act, ...who };
  return (
    redoing(context, step, who) ?? {
      kind: context.started ? "doing" : "notStarted",
      ...who,
    }
  );
}
/** 最後一次是退回到這一步才算重做：好幾步同時走時各認各的，標完成就會離開 doing */
function redoing(
  { events, steps }: StatusContext,
  step: CardStep,
  who: Pick<StepLine, "waits" | "role">,
): StepLine | null {
  const event = lastBackOf(events, step, ["back", "version"]);
  if (event?.ev !== "back" || !event.round) return null;
  const { from, to, tos } = backValueOf(event);
  if (!(tos ?? [to]).includes(step.stepId)) return null;
  const { round, reason } = event;
  const source = steps.find(({ stepId }) => stepId === from);
  return {
    kind: "redo",
    ...who,
    round,
    max: source ? maxOf(source) : null,
    reason: cut(reason),
  };
}
/** 最多退回幾次：整步共用的，不然看第一個有退回的條件 */
function maxOf({ back, conditions = [] }: CardStep) {
  if (back) return back.max;
  for (const condition of conditions)
    if ("back" in condition && condition.back) return condition.back.max;
  return null;
}

export function reviewing(context: StatusContext, step: CardStep): StepLine {
  const { review, isHuman } = context;
  const waiting =
    review?.state === "changes"
      ? []
      : (review?.reviewers ?? []).filter(({ result }) => !result);
  const ids = [...new Set(waiting.map(({ participantId }) => participantId))];
  if (!ids.length) return doing(context, step, "sendReview");
  const people = ids.filter(isHuman);
  return people.length
    ? { kind: "approve", act: "review", waits: people }
    : { kind: "aiJudging", act: "review", waits: ids };
}
