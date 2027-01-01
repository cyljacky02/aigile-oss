// 卡片走到這裡，要通知誰、要跑哪些自動步驟。每件事用 dedupe 只排一次，流程重算幾次都一樣。只算，不寫資料庫
import type { flow_runs } from "../../db/schema.ts";
import {
  type Connection,
  type FlowSettings,
  isNotifying,
  isSameTarget,
  matchesCard,
  type Target,
  triesOf,
} from "./flow-connection-store.ts";
import type { StepEvent } from "../flow-card-types.ts";
import type { Card, Run } from "./flow-run-records.ts";
import type { AutoStep, Hook, NewStep } from "../flow-types.ts";
import { type Recipient, whyUnusable } from "./flow-run-send.ts";
import type { LauncherScript } from "./flow-scripts.ts";
import { resetsOf } from "../state/flow-progress.ts";
import { parseList } from "../../access/permission-lists.ts";

const MINUTE = 60_000;
const NOTICE_TRIES = 3;

/** flow-card-view.ts 算好的，這張卡現在每一步的樣子。auto、decision 的內容這裡會補 */
export interface StepState {
  stepId: string;
  status: string;
  phase?: string;
  /** 輪到他的那則已經叫醒他了 */
  doerWoken?: boolean;
  doer?: { participantId: string };
  conditions?: { state: string }[];
  auto?: AutoState | null;
  decision?: { range?: string[]; sentCount?: number } | null;
}
export interface AutoState {
  type: string;
  /** 連線或腳本的 id */
  ref?: string;
  state: string;
  /** 前面都過了，可以跑 */
  open?: boolean;
  /** 從第幾次重來算起 */
  gen: number;
  run?: string | null;
  tries?: number;
  name?: string;
  result?: string;
  failKind?: string;
  lastError?: string;
  callback?: string;
  nextAt?: string;
  deadline?: string;
  launcher?: { name: string; online: boolean; lastSeenAt: number };
}
/** 這張卡的流程；runs、notices 是這裡補上的 */
export interface CardFlow {
  flow: { id?: string; steps: NewStep[] };
  v2: { events: StepEvent[]; lock: { state: string | null } };
  runs?: Run[];
  notices?: unknown[];
}
/** 自動步驟新排的一筆；why 有值表示現在就知道跑不了 */
export interface PlannedAuto {
  step: NewStep;
  state: AutoState;
  run: Run;
  why: string | null;
}
interface Situation {
  card: Card;
  flow: { id?: string; steps: NewStep[] };
  settings: FlowSettings;
  events: StepEvent[];
  scripts: LauncherScript[];
  existing: Run[];
  randId(prefix: string): string;
}
interface BackValue {
  why?: string;
  to?: string;
  tos?: string[];
}

export const hasOutside = (
  flow: { id?: string; steps: NewStep[] } | null | undefined,
) => !!flow?.steps?.some((step) => step.hooks?.length || step.auto);

/** 步驟上的通知；連線自己訂的，時機是存的字串 */
type Notice = Pick<Hook, "id"> & { ev: string; to: Target };

/** 連線自己選的「什麼時候送」，換成跟步驟上的通知一樣的寫法 */
function subscribedHooks(
  connections: Connection[],
  step: NewStep,
  flow: { id?: string },
) {
  const hooks = new Map<string, Notice>();
  for (const { id, events = [] } of connections.filter(isNotifying))
    for (const event of events) {
      const isStep = event.step === "*" || event.step === step.id;
      const isFlow =
        !event.flow ||
        event.flow === flow.id ||
        flow.id?.startsWith(`${event.flow}-`);
      const key = `c_${id}_${event.ev}`;
      if (isStep && isFlow && !hooks.has(key))
        hooks.set(key, { id: key, ev: event.ev, to: { kind: "conn", id } });
    }
  return [...hooks.values()];
}
/** 用哪個連線、哪支腳本 */
function refOf(auto: AutoStep) {
  if (auto.type === "api") return auto.conn;
  return auto.type === "script" ? auto.script : "trigger";
}
const isStuck = ({ status, phase, auto, conditions = [] }: StepState) =>
  status === "stuck" ||
  auto?.state === "failed" ||
  (status === "ready" && phase === "before") ||
  conditions.some(({ state }) => state === "escalated");

export function runPlan(situation: Situation) {
  const { card, flow, settings, events, scripts, existing } = situation;
  const now = Date.now();
  const resets: { seq: Map<string, number> } = resetsOf(events);
  const seen = new Set(existing.map(({ dedupe }) => dedupe));
  const added: Run[] = [];

  /** 排過的是 null */
  function add(
    step: NewStep,
    key: string,
    values: Pick<Run, "kind" | "ev" | "ref"> &
      Partial<typeof flow_runs.$inferSelect>,
  ) {
    if (seen.has(key)) return null;
    seen.add(key);
    const run: Run = {
      id: situation.randId("run"),
      project: card.project,
      card_seq: card.seq,
      step_id: step.id,
      dedupe: key,
      state: "queued",
      tries: 0,
      max_tries: NOTICE_TRIES,
      next_at: now,
      launcher_id: null,
      claim_hash: null,
      result: null,
      created_at: now,
      updated_at: now,
      ...values,
    };
    added.push(run);
    return run;
  }
  /** 專案關掉對外的時候，送給連線的只記一筆，不送 */
  const offIfClosed = (to: Target): Partial<Run> =>
    to.kind === "conn" && !settings.on ? { state: "off", next_at: null } : {};

  /** 這個通知現在該不該送；同一個代號只送一次，退回重來才會再送 */
  function occurrenceOf(
    { ev }: Notice,
    step: NewStep,
    state: StepState,
    stuckKey: string,
  ) {
    const resetAt = resets.seq.get(step.id) || 0;
    if (ev === "start")
      return ["ready", "review", "done"].includes(state.status)
        ? `start:${resetAt}`
        : null;
    if (ev === "done") {
      if (state.status !== "done") return null;
      // 決策點改選之後算新的一次
      const choice = state.decision
        ? events.findLast(
            (event) => event.ev === "choose" && event.step_id === step.id,
          )
        : null;
      return `done:${Math.max(resetAt, choice?.seq || 0)}`;
    }
    if (ev === "stuck") return isStuck(state) ? stuckKey : null;
    if (ev !== "back") return null;
    const back = events.findLast((event) => {
      if (event.ev !== "back") return false;
      const { why, to, tos } = parseList<BackValue>(event.value ?? undefined);
      return !why && (tos || [to]).includes(step.id);
    });
    return back ? `back:${back.seq}` : null;
  }
  function planNotices(step: NewStep, state: StepState) {
    const own = step.hooks ?? [];
    const subscribed = subscribedHooks(settings.conns, step, flow).filter(
      (hook) =>
        !own.some(
          (each) => each.ev === hook.ev && isSameTarget(each.to, hook.to),
        ),
    );
    const hooks = [...own, ...subscribed];
    const { failTo } = settings;
    const resetAt = resets.seq.get(step.id) || 0;
    const stuckKey = `stuck:${resetAt}:${state.auto?.gen || 0}`;
    const isToldAnyway = hooks.some(
      ({ ev, to }) => ev === "stuck" && isSameTarget(to, failTo),
    );
    // 專案的「失敗通知誰」。這一步自己會通知同一個對象，就不送第二次
    if (failTo && isStuck(state) && !isToldAnyway)
      add(step, `f:${card.seq}:${step.id}:${stuckKey}`, {
        kind: "notify",
        ev: "stuck",
        ref: JSON.stringify(failTo),
        ...offIfClosed(failTo),
      });
    for (const hook of hooks) {
      const { id, ev, to } = hook;
      const connection =
        to.kind === "conn"
          ? settings.conns.find((each) => each.id === to.id)
          : undefined;
      if (connection && !matchesCard(connection, card)) continue;
      const occurrence = occurrenceOf(hook, step, state, stuckKey);
      if (!occurrence) continue;
      const isPerson = to.kind !== "conn" && to.kind !== "group";
      const recipient: Recipient =
        ev === "start" && state.doerWoken && isPerson
          ? { ...to, skip: state.doer?.participantId }
          : to;
      add(step, `h:${card.seq}:${step.id}:${id}:${occurrence}`, {
        kind: "notify",
        ev,
        ref: JSON.stringify(recipient),
        ...(connection ? { max_tries: triesOf(connection) } : {}),
        ...offIfClosed(to),
      });
    }
  }

  function whyBlocked(auto: AutoStep, script: unknown) {
    const { type } = auto;
    const { on, conns } = settings;
    // 等外面觸發不送東西，沒有任何連線也能用；全部暫停時照樣找人
    if (type === "trigger")
      return !on && conns.length ? "專案的連線與腳本全部暫停中" : null;
    if (type === "api")
      return whyUnusable(
        settings,
        conns.find(({ id }) => id === auto.conn),
      );
    if (!on) return "專案沒有打開對外連線與腳本";
    return script ? null : "腳本沒有登記了，或電腦停用了";
  }
  const autoKey = (step: NewStep, { gen }: AutoState) =>
    `a:${card.seq}:${step.id}:${gen}`;
  /** 已經排過的是 null */
  function planAuto(step: NewStep, state: AutoState): PlannedAuto | null {
    const auto = step.auto as AutoStep;
    const { type, retry, timeoutMin } = auto;
    const script =
      type === "script"
        ? scripts.find(({ id }) => id === auto.script)
        : undefined;
    const why = whyBlocked(auto, script);
    const deadline = now + timeoutMin * MINUTE;
    let start: Partial<Run> = {};
    if (why) start = { state: "failed", next_at: null, result: why };
    else if (type === "trigger")
      start = { state: "waiting", tries: 1, next_at: deadline };
    else if (script)
      start = { launcher_id: script.launcherId, next_at: deadline };
    const run = add(step, autoKey(step, state), {
      kind: type,
      ev: "run",
      ref: refOf(auto),
      max_tries: 1 + retry,
      ...start,
    });
    return run && { step, state, run, why };
  }
  return { added, autoKey, planNotices, planAuto };
}
