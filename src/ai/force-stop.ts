// 強制停止：主人在網頁停掉一隻 AI 的接入程式。狀態存 app_settings（不改資料表），停止訊號跟著現有的未讀數回應送，不加輪詢。
import { and, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import {
  app_settings as settings,
  launcher_jobs as jobs,
  launchers,
  participants,
} from "../db/schema.ts";

const PREFIX = "forcestop:";
const OLD_AFTER_MS = 30_000; // 回了停止這麼久還沒收到確認＝舊版接入程式不認得
const BEAT_WAIT_MS = 16 * 60_000; // 沒有即時門鈴時，最慢等一次保底心跳
const RECENT_MS = 20 * 60_000; // 這段時間內有上線或待命，才當作還開著
const LOG_MAX = 20;

/** 一筆經過。時間都是毫秒 */
interface LogEntry {
  at: number;
  kind: "stop" | "ack" | "resume" | "reconnect";
  byName?: string;
  pc?: string;
  folder?: string;
  way?: "launcher" | "command";
}
/** 存在 app_settings 的內容；0 是還沒發生 */
interface StopRecord {
  on: boolean;
  at: number;
  by: string;
  byName: string;
  /** 按停止的當下還開著 */
  alive: boolean;
  beats: number;
  firstBeatAt: number;
  ackAt: number;
  reconnectedAt: number;
  log: LogEntry[];
}

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 即時門鈴：叫接入程式現在就查一次 */
  ring(ids: string[], at: string, info: { forceStop: true }): void;
  realtime: boolean;
}

function parse(value: string | undefined): StopRecord | null {
  try {
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}
const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);
const withLog = (record: StopRecord, entry: LogEntry): StopRecord => ({
  ...record,
  log: [...(record.log ?? []), entry].slice(-LOG_MAX),
});

export function forceStop({
  orm,
  readJson,
  requireHuman,
  peopleMap,
  ring,
  realtime,
}: Deps) {
  async function read(id: string) {
    const [row] = await orm
      .select({ value: settings.value })
      .from(settings)
      .where(eq(settings.key, PREFIX + id));
    return row;
  }
  const get = async (id: string) => parse((await read(id))?.value);
  async function all() {
    const rows = await orm
      .select()
      .from(settings)
      .where(and(gte(settings.key, PREFIX), lt(settings.key, "forcestop;"))); // ; 是 : 的下一個字元
    return new Map(
      rows.map((row) => [row.key.slice(PREFIX.length), parse(row.value)]),
    );
  }

  /** 心跳與確認可能跟停止或恢復同時到達：只有讀到的紀錄仍是最新版才寫入，不然重讀再算一次。transition 原樣傳回＝不用寫 */
  async function change(
    id: string,
    transition: (record: StopRecord | null) => StopRecord | null,
  ) {
    for (;;) {
      const row = await read(id);
      const current = parse(row?.value);
      const next = transition(current);
      if (next === current) return { record: current, changed: false };
      const value = JSON.stringify(next);
      const { rowCount } = row
        ? await orm
            .update(settings)
            .set({ value })
            .where(
              and(eq(settings.key, PREFIX + id), eq(settings.value, row.value)),
            )
        : await orm
            .insert(settings)
            .values({ key: PREFIX + id, value })
            .onConflictDoNothing();
      if (rowCount) return { record: next, changed: true };
    }
  }

  function stateOf(record: StopRecord, now: number) {
    if (!record.on) return null;
    if (record.ackAt) return "stopped";
    if (record.firstBeatAt && now - record.firstBeatAt > OLD_AFTER_MS)
      return "ignored";
    return record.alive && now - record.at < BEAT_WAIT_MS
      ? "stopping"
      : "stopped";
  }
  /** 給畫面的狀態：stopping 等它收到／stopped 已停／ignored 停了還在送心跳 */
  function view(record: StopRecord | null | undefined) {
    if (!record) return null;
    return {
      state: stateOf(record, Date.now()),
      at: iso(record.at),
      byName: record.byName || "",
      beats: record.beats || 0,
      waitMin: realtime ? 1 : 15,
      since: iso(record.ackAt || record.at),
      reconnectedAt: iso(record.reconnectedAt),
      log: (record.log ?? []).map((entry) => ({ ...entry, at: iso(entry.at) })),
    };
  }

  /** 接入程式與等待腳本查未讀數時呼叫：數它回了幾次停止（確認收到之後就不再寫） */
  async function beat(id: string, seen: StopRecord) {
    if (seen.ackAt) return seen;
    const { record } = await change(id, (current) =>
      !current?.on || current.at !== seen.at || current.ackAt
        ? current
        : {
            ...current,
            beats: (current.beats || 0) + 1,
            firstBeatAt: current.firstBeatAt || Date.now(),
          },
    );
    return record;
  }

  /** 在電腦上重跑接入指令＝解除 */
  async function reconnected(id: string) {
    const now = Date.now();
    await change(id, (record) =>
      record?.on
        ? withLog(
            { ...record, on: false, reconnectedAt: now },
            { at: now, kind: "reconnect" },
          )
        : record,
    );
  }

  async function ownedAi(ctx: RequestScope, me: Viewer, id: string) {
    requireHuman(me);
    const ai = (await peopleMap(ctx)).get(id);
    if (ai?.kind !== "ai" || ai.status === "deleted")
      throw new ApiError(404, "NOT_FOUND", "找不到這隻 AI");
    if (ai.owner_id !== me.id)
      throw new ApiError(
        403,
        "FORBIDDEN",
        "只有這隻 AI 的主人能強制停止或恢復",
      );
    return ai;
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/my-ais/:id/force-stop", async (c) => {
      const me = c.get("me");
      const ai = await ownedAi(c.get("ctx"), me, c.req.param("id"));
      if (ai.status !== "active")
        throw new ApiError(409, "AI_DISABLED", "這隻 AI 已停用，不用再停。");
      const existing = await get(ai.id);
      if (existing?.on) return c.json({ forceStop: view(existing) });
      const now = Date.now();
      const mine = and(
        eq(jobs.ai_id, ai.id),
        eq(jobs.owner_id, me.id),
        eq(jobs.status, "opened"),
      );
      const [opened] = await orm
        .select({ pc: launchers.name, folder: jobs.folder })
        .from(jobs)
        .innerJoin(launchers, eq(launchers.id, jobs.launcher_id))
        .where(mine)
        .orderBy(desc(jobs.created_at))
        .limit(1);
      const [seen] = await orm
        .select({
          standby_at: participants.standby_at,
          last_seen_at: participants.last_seen_at,
        })
        .from(participants)
        .where(eq(participants.id, ai.id));
      const seenAt = Math.max(seen?.standby_at ?? 0, seen?.last_seen_at ?? 0);
      const { record, changed } = await change(ai.id, (current) =>
        current?.on
          ? current
          : withLog(
              {
                ...current,
                on: true,
                at: now,
                by: me.id,
                byName: me.name,
                alive: seenAt > now - RECENT_MS,
                beats: 0,
                firstBeatAt: 0,
                ackAt: 0,
                reconnectedAt: 0,
                log: current?.log ?? [],
              },
              {
                at: now,
                kind: "stop",
                byName: me.name,
                pc: opened?.pc ?? "",
                folder: opened?.folder ?? "",
              },
            ),
      );
      if (!changed) return c.json({ forceStop: view(record) });
      await orm
        .update(participants)
        .set({ standby_at: 0 })
        .where(eq(participants.id, ai.id));
      // 平台開的視窗一併立刻關
      await orm
        .update(jobs)
        .set({
          wrap_requested_at: sql`COALESCE(${jobs.wrap_requested_at}, ${now})`,
          stop_requested_at: sql`COALESCE(${jobs.stop_requested_at}, ${now})`,
        })
        .where(
          and(mine, isNull(jobs.window_closed_at), isNotNull(jobs.stop_hash)),
        );
      ring([ai.id], new Date(now).toISOString(), { forceStop: true });
      return c.json({ forceStop: view(record) });
    })
    .post("/api/my-ais/:id/resume", async (c) => {
      const me = c.get("me");
      const ai = await ownedAi(c.get("ctx"), me, c.req.param("id"));
      const body = await readJson(c.req.raw).catch(() => null);
      const way = body?.way === "launcher" ? "launcher" : "command";
      const now = Date.now();
      const { record } = await change(ai.id, (current) =>
        current?.on
          ? withLog(
              { ...current, on: false },
              { at: now, kind: "resume", byName: me.name, way },
            )
          : current,
      );
      return c.json({ forceStop: view(record) });
    })
    // 接入程式：收到停止、要結束了
    .post("/api/me/force-stop/ack", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai")
        throw new ApiError(403, "FORBIDDEN", "只有 AI 的接入程式會回報。");
      const now = Date.now();
      await change(me.id, (current) =>
        current?.on && !current.ackAt
          ? withLog({ ...current, ackAt: now }, { at: now, kind: "ack" })
          : current,
      );
      return c.json({ ok: true });
    });

  return { routes, get, all, view, beat, reconnected };
}
