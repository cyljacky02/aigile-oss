// 一筆 flow_runs 的結果：成功、失敗、之後再試。寫進步驟事件，重算流程，失敗就找人
import { and, eq, inArray } from "drizzle-orm";
import type { Orm } from "../../db/client.ts";
import { flow_runs as runs } from "../../db/schema.ts";
import { isSameTarget, type Target } from "./flow-connection-store.ts";
import { RETRY_MS } from "./flow-deliveries.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { EVENT_NAMES, readText } from "./flow-payload.ts";
import type { FlowRunNotices } from "./flow-run-notices.ts";
import {
  type Card,
  type FlowRunRecords,
  OPEN_STATES,
  type Run,
  type RunContext,
} from "./flow-run-records.ts";
import type { NewStep } from "../flow-types.ts";
import { parseList } from "../../access/permission-lists.ts";
import { failureOf } from "../../db/client.ts";

const MINUTE = 60_000;
const MAX_NOTE = 500;
const MAX_REASON = 200;
const DEFAULT_WAIT_MINUTES = 60;
const NOTICE_TRIES = 3;

/** direct：再跑也沒用；retry：試完次數還是失敗 */
type FailureKind = "direct" | "retry";

/** 排一筆。同一件事已經排過是 false */
export async function insertRun(orm: Orm, run: typeof runs.$inferInsert) {
  const added = await orm
    .insert(runs)
    .values(run)
    .onConflictDoNothing({ target: runs.dedupe })
    .returning({ id: runs.id });
  return added.length > 0;
}

export function flowRunResults({
  orm,
  randId,
  ready,
  peopleMap,
  refreshFlow,
  records,
  notices,
  startSending,
}: Pick<
  FlowOutsideDeps,
  "orm" | "randId" | "ready" | "peopleMap" | "refreshFlow"
> & {
  records: FlowRunRecords;
  notices: FlowRunNotices;
  /** 背景送出這一筆 */
  startSending(id: string): void;
}) {
  /** 重算這張卡的流程，後面的步驟才會開始 */
  async function recalculate(card: Card) {
    await ready();
    const people = await peopleMap({});
    const actor =
      people.get(card.owner_id as string) ?? people.get(card.created_by);
    await refreshFlow(card, { system: true }, actor).catch((error: Error) =>
      console.error("flow ext recalc failed:", failureOf(error)),
    );
  }
  /** 通知送不出去，告訴專案設定的那位。他就是送不到的那個、這則本來就是失敗通知，就不再送，免得繞圈 */
  async function tellFailure(
    run: Run,
    { card, step }: RunContext,
    to: Target | null,
    isOn: boolean,
  ) {
    if (!run.dedupe.startsWith("h:") || !to) return;
    if (isSameTarget(to, parseList<Target>(run.ref))) return;
    if (to.kind === "conn" && !isOn) return;
    const id = randId("run");
    const now = Date.now();
    const isAdded = await insertRun(orm, {
      id,
      project: card.project,
      card_seq: card.seq,
      step_id: step.id,
      kind: "notify",
      ev: "notifyFail",
      ref: JSON.stringify(to),
      dedupe: `f:${card.seq}:${step.id}:notify:${run.id}`,
      state: "queued",
      max_tries: NOTICE_TRIES,
      next_at: now,
      created_at: now,
      updated_at: now,
    });
    if (isAdded) startSending(id);
  }
  async function succeed(
    run: Run,
    { card, step }: RunContext,
    note: string,
    link: string | null,
  ) {
    await records.addEvent(card, step.id, "autoOk", {
      value: {
        run: run.id,
        ...(note ? { note: readText(note, MAX_NOTE) } : {}),
        ...(link ? { link } : {}),
      },
    });
    await records.giveItems(card, step, link || "自動：成功");
    const detail = note ? `：${note}` : "";
    await records.addLog(card, `流程「${step.name}」自動步驟成功${detail}`);
  }
  async function giveUp(
    run: Run,
    { card, step }: RunContext,
    note: string,
    kind: FailureKind,
  ) {
    await records.addEvent(card, step.id, "autoFail", {
      value: { run: run.id, final: true, note: readText(note, MAX_NOTE), kind },
    });
    const tries = Math.max(1, run.tries);
    const line = `流程「${step.name}」自動步驟失敗（試了 ${tries} 次）：${note}`;
    await records.addLog(card, line);
    await notices.askToDecide(card, step, readText(note, MAX_REASON));
  }

  /** 結束一筆。已經結束的不再寫，回傳 false：重複、晚到的回報只算一次 */
  async function finish(
    run: Run,
    state: "ok" | "failed",
    note: string,
    {
      link = null,
      kind = "direct",
    }: { link?: string | null; kind?: FailureKind } = {},
  ) {
    const finished = await orm
      .update(runs)
      .set({
        state,
        next_at: null,
        result: readText(note, MAX_NOTE) || null,
        updated_at: Date.now(),
      })
      .where(and(eq(runs.id, run.id), inArray(runs.state, OPEN_STATES)))
      .returning({ id: runs.id });
    if (!finished.length) return false;
    const context = await records.contextOf(run);
    if (!context) return true;
    const { card, step, settings } = context;
    if (run.kind === "notify") {
      if (state !== "failed") return true;
      const what = EVENT_NAMES[run.ev];
      const line = `流程「${step.name}」${what}的通知沒送出去：${note}`;
      await records.addLog(card, line);
      await tellFailure(run, context, settings.failTo, settings.on);
      return true;
    }
    if (!(await records.isCurrent(context, run))) {
      const line = `流程「${step.name}」舊的自動結果不採用（這一步已經重來）`;
      await records.addLog(card, line);
      return true;
    }
    if (state === "ok") await succeed(run, context, note, link);
    else await giveUp(run, context, note, kind);
    await recalculate(card);
    return true;
  }
  /** 這一次失敗：還有次數就再排，沒有就結束。isFinal：再試也沒用。回傳有沒有結束 */
  async function fail(
    run: Run,
    why: string,
    isFinal = false,
    /** 電腦可能還在跑：別人重新領走之前，它晚到的結果還是算 */
    { keepsClaim = false } = {},
  ) {
    if (isFinal || run.tries >= run.max_tries)
      return finish(run, "failed", why, { kind: isFinal ? "direct" : "retry" });
    const now = Date.now();
    // 腳本等電腦來領，所以是等多久，不是多久之後再送
    const context = run.kind === "script" ? await records.contextOf(run) : null;
    const minutes = context?.step.auto?.timeoutMin || DEFAULT_WAIT_MINUTES;
    await orm
      .update(runs)
      .set({
        state: "queued",
        claim_hash: keepsClaim ? run.claim_hash : null,
        next_at: now + (context ? minutes * MINUTE : RETRY_MS),
        result: why,
        updated_at: now,
      })
      .where(
        and(
          eq(runs.id, run.id),
          eq(runs.tries, run.tries),
          inArray(runs.state, OPEN_STATES),
        ),
      );
    return false;
  }
  /** 排的時候就知道跑不了：找人決定，再重算 */
  async function reportBlocked(card: Card, step: NewStep, why: string) {
    await notices.askToDecide(card, step, why);
    await recalculate(card);
  }
  return { finish, fail, reportBlocked };
}
export type FlowRunResults = ReturnType<typeof flowRunResults>;
