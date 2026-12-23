// 強制停止：主人在網頁停掉一隻 AI 的接入程式。狀態存 app_settings（不改資料表），停止訊號跟著現有的未讀數回應送，不加輪詢。
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type Person,
  type ReadJson,
  type RequestScope,
  type Row,
  type Viewer,
} from "./api.ts";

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
  db: Db;
  readJson: ReadJson;
  requireHuman(me: Viewer): void;
  peopleMap(ctx: RequestScope): Promise<Map<string, Person>>;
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
  db,
  readJson,
  requireHuman,
  peopleMap,
  ring,
  realtime,
}: Deps) {
  const read = (id: string) =>
    db.get<Row<"app_settings", "value">>(
      "SELECT value FROM app_settings WHERE key = ?",
      PREFIX + id,
    );
  const get = async (id: string) => parse((await read(id))?.value);
  async function all() {
    const rows = await db.all<Row<"app_settings">>(
      "SELECT key, value FROM app_settings WHERE key >= 'forcestop:' AND key < 'forcestop;'",
    );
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
      const { changes } = row
        ? await db.run(
            "UPDATE app_settings SET value = ? WHERE key = ? AND value = ?",
            value,
            PREFIX + id,
            row.value,
          )
        : await db.run(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
            PREFIX + id,
            value,
          );
      if (changes) return { record: next, changed: true };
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
      const opened = await db.get<
        { pc: string } & Row<"launcher_jobs", "folder">
      >(
        `SELECT l.name AS pc, j.folder FROM launcher_jobs j JOIN launchers l ON l.id = j.launcher_id
        WHERE j.ai_id = ? AND j.owner_id = ? AND j.status = 'opened' ORDER BY j.created_at DESC LIMIT 1`,
        ai.id,
        me.id,
      );
      const seen = await db.get<
        Row<"participants", "standby_at" | "last_seen_at">
      >(
        "SELECT standby_at, last_seen_at FROM participants WHERE id = ?",
        ai.id,
      );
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
      await db.run(
        "UPDATE participants SET standby_at = 0 WHERE id = ?",
        ai.id,
      );
      // 平台開的視窗一併立刻關
      await db.run(
        `UPDATE launcher_jobs SET wrap_requested_at = COALESCE(wrap_requested_at, ?), stop_requested_at = COALESCE(stop_requested_at, ?)
        WHERE ai_id = ? AND owner_id = ? AND status = 'opened' AND window_closed_at IS NULL AND stop_hash IS NOT NULL`,
        now,
        now,
        ai.id,
        me.id,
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
