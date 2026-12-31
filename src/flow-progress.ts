// 從卡片發生過的事算出走到哪：哪些作廢重來、選了什麼、退回幾次、自動步驟跑到哪、逾時沒、同意的是哪個版本
import type {
  AutoProgress,
  CardSize,
  Choice,
  Resets,
  StepEvent,
  StepMark,
} from "./flow-card-types.ts";
import {
  ancestors,
  isDecision,
  pathState,
  type Graph,
  type StepNode,
} from "./flow-rules.ts";
import type { Flow, NewStep, Step, Timeout } from "./flow-types.ts";

export const SHA40 = /^[0-9a-f]{40}$/;
export const isSha = (value: unknown): value is string =>
  typeof value === "string" && SHA40.test(value);

/** 沒有內容（null）時回 null，讀欄位會丟錯；下面沿用舊的行為，其他地方用 parseValue */
function readFields<Fields>(value: string | null): Fields {
  try {
    return JSON.parse(String(value));
  } catch {
    return JSON.parse("{}");
  }
}
/** 事件的 value。都是伺服器自己存的，讀的人指定裡面有什麼；沒有內容就是 {} */
export const parseValue = <Fields = Record<string, unknown>>(
  value: string | null,
): Partial<Fields> => readFields<Partial<Fields>>(value) || {};

/** 退回、換版、跳步要重來的步驟 */
const redoneSteps = (event: StepEvent) =>
  readFields<{ range?: string[] }>(event.value).range ?? [];

/** 升級處理（再給一次、放行、停掉）只看重來之後的；停掉只有換版才清掉 */
export function resetsOf(events: StepEvent[]): Resets {
  const seq = new Map<string, number>();
  const at = new Map<string, string>();
  const version = new Map<string, number>();
  for (const event of events) {
    if (!["back", "version", "jump"].includes(event.ev)) continue;
    for (const id of redoneSteps(event)) {
      seq.set(id, event.seq);
      at.set(id, event.at);
      if (event.ev === "version") version.set(id, event.seq);
    }
  }
  return { seq, at, version };
}

/** 事件還算不算數：重來之後的才算 */
export const isLiveIn =
  (seq: Resets["seq"]) =>
  (event: StepEvent): boolean =>
    event.seq > (seq.get(event.step_id) || 0);

export function lastEscalation(
  events: StepEvent[],
  stepId: string,
  conditionId: string,
  resets: Resets = resetsOf(events),
): StepEvent | null {
  const isCurrent = (event: StepEvent) => {
    const since = event.ev === "stop" ? resets.version : resets.seq;
    return event.seq > (since.get(stepId) || 0);
  };
  return (
    events.findLast(
      (event) =>
        event.step_id === stepId &&
        event.condition_id === conditionId &&
        ["escalate", "retry", "release", "stop"].includes(event.ev) &&
        isCurrent(event),
    ) ?? null
  );
}

/**
 * 真的退回幾次、「再給一次」幾次，從換版之後算。超過上限找人那次沒有退；再給一次會退一次、上限加 1。
 * 沒給 conditionId 是整步共用
 */
export function backCounts(
  events: StepEvent[],
  stepId: string,
  conditionId: string | null = null,
): { rounds: number; retries: number } {
  const versions = events.filter((event) => {
    if (event.ev !== "version") return false;
    const { range } = parseValue<{ range: string[] }>(event.value);
    return (range ?? [event.step_id]).includes(stepId);
  });
  const from = Math.max(0, ...versions.map((event) => event.seq));
  const mine = events.filter(
    (event) =>
      event.step_id === stepId &&
      (!conditionId || event.condition_id === conditionId) &&
      event.seq > from &&
      // 有 why 的是問問題的次數用完或沒人答，不是退回
      !parseValue(event.value).why,
  );
  const count = (kind: string) =>
    mine.filter((event) => event.ev === kind).length;
  const retries = count("retry");
  return {
    rounds: Math.max(0, count("reject") - count("escalate") + retries),
    retries,
  };
}

// ---------- 決策點 ----------
/** 每個決策點現在選的答案。退回作廢的不算；改選以最後一次為準 */
export function choicesOf(
  flow: Graph<Step>,
  events: StepEvent[],
  resets: Resets = resetsOf(events),
): Map<string, Choice> {
  const choices = new Map<string, Choice>();
  const isLive = isLiveIn(resets.seq);
  for (const step of flow.steps.filter(isDecision)) {
    const event = events.findLast(
      (item) =>
        item.ev === "choose" && item.step_id === step.id && isLive(item),
    );
    if (!event) continue;
    const saved = readFields<Choice>(event.value);
    if (!step.decision.options.some(({ id }) => id === saved.optionId))
      continue;
    choices.set(step.id, {
      ...saved,
      by: event.by_id,
      at: event.at,
      reason: event.reason || null,
      seq: event.seq,
    });
  }
  return choices;
}
/** 沒選到、不會走的步驟；還沒選的決策點不算 */
export function deadOf(
  flow: Graph<Step>,
  choices: Map<string, Choice>,
  size: CardSize,
): Set<string> {
  const choice = Object.fromEntries(
    [...choices].map(([id, { optionId }]) => [id, optionId]),
  );
  const states = pathState(flow, { choice, closed: () => true, size });
  return new Set(
    [...states].filter(([, state]) => state === "dead").map(([id]) => id),
  );
}

// ---------- 自動步驟 ----------
interface AutoFields {
  run?: string;
  note?: string;
  link?: string;
  kind?: string;
  /** 不會再自動重跑 */
  final?: boolean;
}
/** 從最後一次「再跑一次」或作廢之後算 */
export function autoState(
  step: Pick<Step, "id">,
  events: StepEvent[],
  resets: Resets = resetsOf(events),
): AutoProgress {
  const isLive = isLiveIn(resets.seq);
  const mine = events.filter(
    (event) =>
      event.step_id === step.id && event.ev.startsWith("auto") && isLive(event),
  );
  const retryAt = mine.findLastIndex((event) => event.ev === "autoRetry");
  const current = mine.slice(retryAt + 1);
  const last = current.at(-1);
  const fields: AutoFields = last ? readFields<AutoFields>(last.value) : {};
  const starts = current.filter((event) => event.ev === "autoRun");
  const phase = (): AutoProgress["state"] => {
    switch (last?.ev) {
      case undefined:
        return "idle";
      case "autoRun":
        return "running";
      case "autoOk":
        return "ok";
      case "autoRelease":
        return "released";
      default:
        return fields.final ? "failed" : "queued";
    }
  };
  const lastStart = starts.at(-1);
  return {
    state: phase(),
    tries: starts.length,
    gen: mine[retryAt]?.seq || resets.seq.get(step.id) || 0,
    result: fields.note || null,
    failKind: last?.ev === "autoFail" ? fields.kind || "retry" : null,
    link: fields.link || null,
    reason: last?.reason || null,
    at: last?.at || null,
    byId: last?.by_id || null,
    run: lastStart
      ? (readFields<AutoFields>(lastStart.value).run ?? null)
      : null,
  };
}

// ---------- 逾時 ----------
/** 最多提醒幾次，再沒動就標紅 */
export const REMIND_MAX = 3;
const HOUR_MS = 3_600_000;
const HOURS = { "4h": 4, "12h": 12, "1d": 24, "3d": 72 };
/** 平台自己發的通知、派工，不算有人動 */
export const NOTICES: ReadonlySet<string> = new Set([
  "ask",
  "judgeDispatch",
  "timeout",
  "timeoutThen",
  "qaRemind",
]);

export interface TimeoutState extends Timeout {
  /** 要找第二個人了 */
  thenNow: boolean;
  since: string;
  dueAt: string;
  reminded: number;
  overdue: boolean;
  red: boolean;
  remindNow: boolean;
}
/** 從步驟開始或最後一次有動靜起算；到時提醒，之後每過同樣時間再提醒一次 */
export function stepTimeout({
  flow,
  step,
  startAt,
  marks,
  events,
  activity,
  now,
}: {
  flow: Graph;
  step: Pick<NewStep, "id"> & { conditions?: NewStep["conditions"] };
  startAt: string;
  marks: Pick<StepMark, "step_id" | "at">[];
  events: StepEvent[];
  /** 負責這一步的人最近的訊息或卡片紀錄 */
  activity?: string | null;
  now: number;
}): TimeoutState | null {
  const timeout = step.conditions?.trouble?.timeout;
  if (!timeout) return null;
  const { hours, after, notify, then } = timeout;
  const near = new Set([step.id, ...ancestors(flow, step.id)]);
  const touches = (event: StepEvent) =>
    near.has(event.step_id) || redoneSteps(event).includes(step.id);
  const moves = [
    startAt,
    activity,
    ...marks.filter((mark) => near.has(mark.step_id)).map((mark) => mark.at),
    ...events
      .filter((event) => !NOTICES.has(event.ev) && touches(event))
      .map((event) => event.at),
  ];
  const since = moves.filter(Boolean).map(String).sort().at(-1) ?? "";
  const sentOf = (kind: string) =>
    events.filter(
      (event) =>
        event.ev === kind && event.step_id === step.id && event.at > since,
    );
  const sent = sentOf("timeout");
  const waitMs = (hours || (after ? HOURS[after] : NaN)) * HOUR_MS;
  const due = Date.parse(sent.at(-1)?.at || since) + waitMs;
  const isPast = now >= due;
  const thenNow =
    !!then &&
    now >= Date.parse(since) + waitMs + then.hours * HOUR_MS &&
    !sentOf("timeoutThen").length;
  return {
    ...(hours ? { hours } : { after }),
    ...(notify ? { notify } : {}),
    ...(then ? { then } : {}),
    thenNow,
    since,
    dueAt: new Date(due).toISOString(),
    reminded: sent.length,
    overdue: sent.length > 0 || isPast,
    red: sent.length >= REMIND_MAX && isPast,
    remindNow: isPast && sent.length < REMIND_MAX,
  };
}

// ---------- 同意的是哪個版本 ----------
/** 這一步要交版本（SHA） */
export const wantsSha = (step: Step | null | undefined): boolean =>
  !!step &&
  "conditions" in step &&
  !!step.conditions?.pass?.some(
    (condition) =>
      condition.type === "check" &&
      condition.items?.some((item) => item.key === "sha"),
  );
/** 這一步交的優先；部署沒有自己要交的版本時，看前面「推主分支」交的。退回作廢的不算 */
export function protectSha(
  flow: Pick<Flow, "steps">,
  step: Step,
  events: StepEvent[],
  resetSeq: Resets["seq"],
): string | null {
  const isLive = isLiveIn(resetSeq);
  const reportedIn = ({ id }: StepNode) =>
    events
      .filter(
        (event) =>
          event.ev === "report" && event.step_id === id && isLive(event),
      )
      .map((event) => readFields<{ key?: string; value?: string }>(event.value))
      .filter(({ key, value }) => key === "sha" && isSha(value))
      .at(-1)?.value ?? null;
  const own = reportedIn(step);
  if (own || step.action !== "deploy" || wantsSha(step)) return own;
  const before = ancestors(flow, step.id);
  return (
    flow.steps
      .filter(({ id, action }) => action === "pushMain" && before.has(id))
      .map(reportedIn)
      .find(Boolean) ?? null
  );
}
