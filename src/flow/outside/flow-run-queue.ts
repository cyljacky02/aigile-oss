// 每次重算流程都會進來：把該通知的、該跑的排進 flow_runs，再補上畫面要看的（跑到哪、送了幾則、最近的通知）
import { desc, eq } from "drizzle-orm";
import type { Person, RequestScope } from "../../api.ts";
import { flow_runs } from "../../db/schema.ts";
import { callbackPath } from "./flow-callbacks.ts";
import type { ConnectionAccess } from "./flow-connection-access.ts";
import {
  type FlowConnectionStore,
  type FlowSettings,
  isNotifying,
} from "./flow-connection-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import {
  type AutoState,
  type CardFlow,
  hasOutside,
  type PlannedAuto,
  runPlan,
  type StepState,
} from "./flow-run-plan.ts";
import type { Card, FlowRunRecords, Run } from "./flow-run-records.ts";
import type { NewStep } from "../flow-types.ts";
import { type FlowRunResults, insertRun } from "./flow-run-results.ts";
import type { Recipient } from "./flow-run-send.ts";
import type { FlowScripts, LauncherScript } from "./flow-scripts.ts";
import { parseList } from "../../access/permission-lists.ts";

const SHOWN_NOTICES = 30;
const DELETED = "（連線被刪掉）";
const isoOf = (time: number) => new Date(time).toISOString();

export function flowRunQueue({
  orm,
  sign,
  randId,
  background,
  store,
  access,
  records,
  results,
  send,
  listScripts,
}: Pick<FlowOutsideDeps, "orm" | "sign" | "randId" | "background"> & {
  store: FlowConnectionStore;
  access: ConnectionAccess;
  records: FlowRunRecords;
  results: FlowRunResults;
  send(id: string): Promise<void>;
  listScripts: FlowScripts["listFor"];
}) {
  // ---------- 排 ----------
  /** 排好了，但「開始跑」那筆沒寫到（寫到一半中斷）：補上，不會卡在沒開始 */
  async function repairStart(
    card: Card,
    step: NewStep,
    state: AutoState,
    run: Run | undefined,
  ) {
    if (!run) return;
    const isFailed = run.state === "failed";
    await records.addEvent(card, step.id, "autoRun", {
      value: { run: run.id },
    });
    if (isFailed) await addBlocked(card, step, run.id, run.result || "");
    state.state = isFailed ? "failed" : "running";
    state.run = run.id;
  }
  const addBlocked = (card: Card, step: NewStep, run: string, note: string) =>
    records.addEvent(card, step.id, "autoFail", {
      value: { run, final: true, note, kind: "direct" },
    });
  async function noteStart(card: Card, planned: PlannedAuto) {
    const { step, state, run, why } = planned;
    await records.addEvent(card, step.id, "autoRun", {
      value: { run: run.id },
    });
    Object.assign(state, { state: "running", run: run.id, tries: 1 });
    if (!why) return;
    await addBlocked(card, step, run.id, why);
    await records.addLog(card, `流程「${step.name}」自動步驟沒有跑：${why}`);
    background(() => results.reportBlocked(card, step, why));
    Object.assign(state, { state: "failed", result: why, failKind: "direct" });
  }
  /** 回傳這張卡全部的，新的在前面 */
  async function plan(
    card: Card,
    { flow, v2 }: CardFlow,
    states: StepState[],
    settings: FlowSettings,
    scripts: LauncherScript[],
  ) {
    const existing: Run[] = await orm
      .select()
      .from(flow_runs)
      .where(eq(flow_runs.card_seq, card.seq))
      .orderBy(desc(flow_runs.created_at));
    // 套流程之前就完成的卡不動
    if (["已封存", "已完成"].includes(card.status) && !v2.lock.state)
      return existing;
    const { events } = v2;
    const { added, autoKey, planNotices, planAuto } = runPlan({
      card,
      flow,
      settings,
      events,
      scripts,
      existing,
      randId,
    });
    const starting: PlannedAuto[] = [];
    for (const step of flow.steps) {
      const state = states.find(({ stepId }) => stepId === step.id);
      if (!state || state.status === "notRun") continue;
      planNotices(step, state);
      const { auto } = state;
      if (!step.auto || !auto?.open || auto.state !== "idle") continue;
      const planned = planAuto(step, auto);
      if (planned) starting.push(planned);
      else {
        const key = autoKey(step, auto);
        const run = existing.find(({ dedupe }) => dedupe === key);
        await repairStart(card, step, auto, run);
      }
    }
    // 別的請求先排進去的不算這次的
    const saved: Run[] = [];
    for (const run of added) if (await insertRun(orm, run)) saved.push(run);
    for (const planned of starting)
      if (saved.includes(planned.run)) await noteStart(card, planned);
    const sending = saved.filter(
      ({ state, kind }) => state === "queued" && kind !== "script",
    );
    if (sending.length)
      background(async () => {
        for (const { id } of sending) await send(id);
      });
    return [...saved, ...existing];
  }

  // ---------- 畫面要看的 ----------
  function nameOf(
    { type, ref }: AutoState,
    { conns }: FlowSettings,
    script: LauncherScript | undefined,
  ) {
    if (type === "trigger") return "";
    if (type === "api")
      return conns.find(({ id }) => id === ref)?.name || DELETED;
    return script?.name || "（腳本沒有登記）";
  }
  function progressOf(run: Run): Partial<AutoState> {
    const { state, kind, tries, next_at, result } = run;
    const progress: Partial<AutoState> = { tries: Math.max(1, tries) };
    // 失敗過，等著再送
    if (state === "queued" && kind !== "script" && tries)
      Object.assign(progress, { state: "queued", nextAt: isoOf(next_at ?? 0) });
    else if (next_at) progress.deadline = isoOf(next_at);
    if (result) progress.lastError = result;
    return progress;
  }
  /** 等外面觸發的回報網址，只給負責人看 */
  async function showAuto(
    auto: AutoState,
    runs: Run[],
    settings: FlowSettings,
    scripts: LauncherScript[],
    isManager: () => Promise<boolean>,
  ) {
    const run = runs.find(({ id }) => id === auto.run);
    const script = scripts.find(({ id }) => id === auto.ref);
    auto.name = nameOf(auto, settings, script);
    const isRunning = auto.state === "running";
    if (
      run?.state === "waiting" &&
      auto.type === "trigger" &&
      isRunning &&
      (await isManager())
    )
      auto.callback = await callbackPath(sign, run.id);
    if (run && isRunning) Object.assign(auto, progressOf(run));
    if (script && ["running", "queued", "idle"].includes(auto.state))
      auto.launcher = {
        name: script.launcherName,
        online: script.online,
        lastSeenAt: script.lastSeenAt,
      };
  }
  function noticeOf(run: Run, { conns }: FlowSettings) {
    const { id, step_id, kind, ev, state, tries, updated_at, result } = run;
    const about: Record<string, unknown> = {};
    if (kind === "notify") {
      const to = parseList<Recipient>(run.ref);
      delete to.skip;
      const name = conns.find((each) => each.id === to.id)?.name || DELETED;
      about.ev = ev;
      about.to = to.kind === "conn" ? { kind: "conn", name } : to;
    }
    return {
      id,
      stepId: step_id,
      kind,
      ...about,
      state,
      tries,
      at: isoOf(updated_at),
      ...(result && state !== "ok" ? { error: result } : {}),
    };
  }
  function countSent(decision: StepState["decision"], runs: Run[]) {
    if (!decision) return;
    const { range = [] } = decision;
    decision.sentCount = runs.filter(
      ({ step_id, state }) =>
        range.includes(step_id) && ["sending", "waiting", "ok"].includes(state),
    ).length;
    delete decision.range;
  }

  /** flow-card-view.ts 每次算好流程就呼叫。結果直接補進 cardFlow 和 states */
  async function dispatch(
    card: Card,
    cardFlow: CardFlow,
    states: StepState[],
    ctx: Partial<RequestScope>,
    me: Person | null = null,
  ) {
    const { flow } = cardFlow;
    const settings = await store.read(card.project);
    const isSubscribed = settings.conns.some(
      (each) => isNotifying(each) && each.events?.length,
    );
    if (!hasOutside(flow) && !isSubscribed) {
      for (const { decision } of states) countSent(decision, []);
      return;
    }
    const usesScripts = flow.steps.some(({ auto }) => auto?.type === "script");
    const scripts = usesScripts ? await listScripts(ctx, card.project) : [];
    const runs = await plan(card, cardFlow, states, settings, scripts);
    cardFlow.runs = runs;
    let canManage: boolean | undefined;
    const isManager = async () =>
      (canManage ??= !!me && (await access.canManage(ctx, me, card.project)));
    for (const { auto, decision } of states) {
      if (auto) await showAuto(auto, runs, settings, scripts, isManager);
      countSent(decision, runs);
    }
    cardFlow.notices = runs
      .slice(0, SHOWN_NOTICES)
      .map((run) => noticeOf(run, settings));
  }
  return { dispatch };
}
