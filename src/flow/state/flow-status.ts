// 走流程的卡，欄和那一句話由流程算；人直接結案、直接改狀態的也在這裡認。純函式，不碰資料庫
import type { CardStep, StepEvent } from "../flow-card-types.ts";
import { conditionsOf, isLive } from "./flow-conditions.ts";
import { parseValue } from "./flow-progress.ts";
import { lineOf } from "./flow-status-line.ts";
import type {
  LineDetails,
  LineKind,
  StatusInput,
  StepLine,
} from "./flow-status-work.ts";

const MAX_WAITS = 5;
/** 每一種在哪一欄。好幾步同時在等，取 rank 最小的：卡住、超過次數、等人、有人在做、AI 在判、還沒開始 */
const KINDS: Record<LineKind, { column: string; rank: number }> = {
  stopped: { column: "受阻", rank: 0 },
  missing: { column: "受阻", rank: 0 },
  held: { column: "受阻", rank: 0 },
  autoOffline: { column: "受阻", rank: 0 },
  autoFailed: { column: "待確認", rank: 1 },
  overLimit: { column: "待確認", rank: 1 },
  choose: { column: "待確認", rank: 2 },
  tick: { column: "待確認", rank: 2 },
  approve: { column: "待確認", rank: 2 },
  doing: { column: "進行中", rank: 3 },
  redo: { column: "進行中", rank: 3 },
  autoRunning: { column: "進行中", rank: 4 },
  aiJudging: { column: "進行中", rank: 4 },
  notStarted: { column: "待處理", rank: 5 },
};

// ---------- 人直接改的 ----------
export interface HandClose {
  result: "dropped" | "done";
  reason: string;
  by: string;
  at: string;
  /** 子卡怎麼處理 */
  childSelection?: unknown;
}
/** 人直接結案。之後又跳回去、換流程、改狀態，就不算了 */
export function closedByHand(events: StepEvent[]): HandClose | null {
  const last = events.findLast(({ ev }) =>
    ["jump", "version", "manualStatus"].includes(ev),
  );
  if (last?.ev !== "jump") return null;
  const { dir, result, childSelection } = parseValue(last.value);
  if (dir !== "close") return null;
  return {
    result: result === "dropped" ? "dropped" : "done",
    reason: last.reason || "",
    by: last.by_id,
    at: last.at,
    ...(childSelection ? { childSelection } : {}),
  };
}

export interface ManualStatus {
  status?: string;
  waiting?: boolean;
  /** 跟著母卡結束的，母卡的編號 */
  parent?: string;
  seq: number;
}
/** 人直接改的狀態；叫醒做的人、跳步、換流程之後就不算了 */
export function manualStatus(events: StepEvent[]): ManualStatus | null {
  const last = events.findLast(({ ev }) =>
    ["manualStatus", "manualWake", "jump", "version"].includes(ev),
  );
  return last?.ev === "manualStatus"
    ? { ...parseValue<ManualStatus>(last.value), seq: last.seq }
    : null;
}
/** 直接結案之後又重開：拿掉結案時替決策點選的答案 */
export function afterManualClose(events: StepEvent[]): StepEvent[] {
  if (closedByHand(events)) return events;
  const keyOf = ({ at, by_id }: StepEvent) => `${at}:${by_id}`;
  const closes = new Set(
    events
      .filter(
        ({ ev, value }) => ev === "jump" && parseValue(value).dir === "close",
      )
      .map(keyOf),
  );
  return events.filter(
    (event) =>
      !(
        event.ev === "choose" &&
        event.reason?.startsWith("直接結案時視為選了") &&
        closes.has(keyOf(event))
      ),
  );
}

// ---------- 欄和那一句話 ----------
export interface FlowStatus extends LineDetails {
  column: string;
  kind: LineKind | "paused" | "done";
  stepId?: string;
  stepName?: string;
  paused?: true;
  doneBy?: string;
  doneAt?: string;
  /** 同時還有幾步在走 */
  more?: number;
}
type Line = StepLine & { stepId: string; stepName: string };

/** 最後動手的人：標完成的，或按同意的 */
function lastDone(steps: CardStep[]) {
  const done = steps
    .filter(({ removed }) => !removed)
    .flatMap((step) => [
      ...conditionsOf(step, "approve").flatMap(({ by }) =>
        by.map(({ participantId, at }) => ({
          id: participantId,
          at,
          act: "agree",
        })),
      ),
      ...(step.at && step.by
        ? [{ id: step.by.participantId, at: step.at, act: "done" }]
        : []),
    ])
    .filter(({ id, at }) => id && at);
  return done
    .sort((one, other) => String(one.at).localeCompare(String(other.at)))
    .at(-1);
}
/** null：流程還沒開始，或沒有步驟 */
export function flowStatus({
  steps,
  events = [],
  started = false,
  ownerId = null,
  doers,
  escalators,
  review = null,
  leads = [],
  isHuman = () => true,
}: StatusInput): FlowStatus | null {
  const context = {
    steps,
    events,
    started,
    ownerId,
    doers,
    escalators,
    review,
    leads,
    isHuman,
  };
  const lines: Line[] = steps.filter(isLive).map((step) => ({
    ...lineOf(context, step),
    stepId: step.stepId,
    stepName: step.name,
  }));
  const first = lines.length
    ? lines.reduce((best, line) =>
        KINDS[line.kind].rank < KINDS[best.kind].rank ? line : best,
      )
    : null;

  const pause = events.findLast(({ ev }) => ev === "pause" || ev === "resume");
  if (pause?.ev === "pause")
    return {
      column: first ? KINDS[first.kind].column : "進行中",
      kind: "paused",
      paused: true,
      ...(first ? { stepId: first.stepId, stepName: first.stepName } : {}),
    };
  if (!first) {
    if (!steps.length || steps.some(({ status }) => status === "pending"))
      return null;
    const last = lastDone(steps);
    return {
      column: "已完成",
      kind: "done",
      ...(last ? { doneBy: last.id, doneAt: last.at, act: last.act } : {}),
    };
  }
  const { waits, ...rest } = first;
  const more = lines.length - 1;
  return {
    column: KINDS[first.kind].column,
    ...rest,
    ...(waits?.length ? { waits: waits.slice(0, MAX_WAITS) } : {}),
    ...(more ? { more } : {}),
  };
}
