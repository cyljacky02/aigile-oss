// 檢查項目要 AI 判時叫哪一隻：叫過誰、太久沒判或不能接單就換下一隻
import type { NameOf, StepEvent } from "../flow-card-types.ts";
import type { JudgeCall } from "../flow-condition-types.ts";
import { parseValue } from "./flow-progress.ts";
import type { JudgeCondition } from "../flow-types.ts";

/** 叫了多久沒判就換一隻 */
export const JUDGE_WAIT_MS = 30 * 60_000;

/** AI 現在叫不叫得動；calls 是今天叫過幾次 */
export interface JudgePresence {
  usable: boolean;
  online: boolean;
  seen: number;
  calls: number;
  lastCalled: number;
}
export interface CallInput {
  stepId: string;
  condition: JudgeCondition;
  events: StepEvent[];
  /** 沒有因為退回、換版作廢 */
  isLive: (event: StepEvent) => boolean;
  /** 能判的 AI，已經扣掉做這一步的 */
  aiPool: string[];
  nameOf: NameOf;
  now: number;
}

interface Call {
  to?: string | null;
  reason?: string;
  requestId?: string;
  seq: number;
  at: string;
  legacy: boolean;
}
/** 叫過誰。以前是用 ask 事件記的，也算 */
const callsOf = ({
  stepId,
  condition,
  events,
  isLive,
  aiPool,
}: CallInput): Call[] =>
  events
    .filter((event) => {
      if (event.step_id !== stepId || event.condition_id !== condition.id)
        return false;
      if (!isLive(event)) return false;
      if (event.ev === "judgeDispatch") return true;
      const { to } = parseValue<{ to: string }>(event.value);
      return event.ev === "ask" && to !== undefined && aiPool.includes(to);
    })
    .map((event) => ({
      ...parseValue<Pick<Call, "to" | "reason" | "requestId">>(event.value),
      seq: event.seq,
      at: event.at,
      legacy: event.ev === "ask",
    }));

type Candidate = JudgePresence & { id: string };
/** 最近上線的先，再來是今天叫得少的、最久沒叫的 */
const byAvailability = (a: Candidate, b: Candidate) =>
  b.seen - a.seen ||
  a.calls - b.calls ||
  a.lastCalled - b.lastCalled ||
  a.id.localeCompare(b.id);

/** 該叫下一隻才有；都叫過或不在線，to 是 null，改請負責人 */
function nextCall(
  { condition, now }: CallInput,
  last: Call | undefined,
  called: string[],
  usable: Candidate[],
): JudgeCall | null {
  const isUsable = usable.some(({ id }) => id === last?.to);
  if (last) {
    const isLate = now - Date.parse(last.at) >= JUDGE_WAIT_MS;
    if (!last.to || (isUsable && !isLate)) return null;
  }
  const fresh = usable.filter(({ id }) => !called.includes(id));
  const [online] = fresh.filter((ai) => ai.online).sort(byAvailability);
  // 有指定 AI 的，第一次不在線也叫
  const offline = !last && condition.judge.ai?.length ? fresh[0] : undefined;
  const to = online?.id || offline?.id || null;
  const after = last?.seq || 0;
  if (last) return { to, reason: isUsable ? "timeout" : "unavailable", after };
  if (!to) return { to, reason: "noOnline", after };
  return { to, reason: online ? "online" : "specifiedOffline", after };
}
export function scheduleOf(
  input: CallInput,
  presence: (id: string) => JudgePresence,
) {
  const { aiPool, nameOf } = input;
  const calls = callsOf(input);
  const last = calls.at(-1);
  const called = [...new Set(calls.flatMap(({ to }) => to || []))];
  const usable = aiPool
    .map((id) => ({ id, ...presence(id) }))
    .filter((ai) => ai.usable);
  const next = nextCall(input, last, called, usable);
  const active = next ? next.to : (last?.to ?? null);
  const before = next ? last : calls.at(-2);
  return {
    active,
    next,
    /** 現在可以判的：叫過的都算 */
    allowed: active
      ? [...new Set([...called, active])].filter((id) =>
          usable.some((ai) => ai.id === id),
        )
      : [],
    calls: calls.flatMap(({ to, legacy, seq, requestId }) =>
      to ? { participantId: to, legacy, seq, requestId } : [],
    ),
    assignment: {
      ...(active ? { who: nameOf(active) } : {}),
      ...(!next && last ? { at: last.at } : {}),
      reason: (next || last)?.reason || "online",
      ...(before?.to
        ? { previous: { who: nameOf(before.to), at: before.at } }
        : {}),
    },
  };
}
