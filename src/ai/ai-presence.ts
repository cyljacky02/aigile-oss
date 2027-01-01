// AI 電腦端回報的狀態：哪個對話在待命、今天叫醒幾次、叫醒到上限、watcher 是否正常
import { eq, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import { participants } from "../db/schema.ts";
import type { DirectMessages } from "../messages/direct-messages.ts";

const TAIPEI_MS = 8 * 3600_000;
const SESSION_ID = /^[A-Za-z0-9-]{8,64}$/;
const TRANSPORTS = [
  "connected",
  "degraded",
  "polling",
  "auth_failed",
  "disconnected",
];
const TRANSPORT_MODES = ["sse", "polling"];
const SESSIONS = [
  "idle",
  "ready",
  "busy",
  "waiting_approval",
  "closed",
  "unavailable",
  "marker_missing",
  "fallback_wait",
  "none",
];
/** 只動自己那一筆，心跳又多，不用跟其他寫入排隊 */
export const HEARTBEATS = [
  "POST /api/me/online",
  "POST /api/me/wake-check",
  "POST /api/me/runtime",
];
/** app_settings：watcher 的運行狀態 */
export const runtimeKey = (aiId: string) => `runtime:${aiId}`;

const taipei = (time: number) => new Date(time + TAIPEI_MS).toISOString();
/** 台灣的日期；叫醒次數每天 0 點重算 */
export const wakeDay = (time: number) => taipei(time).slice(0, 10);

type Body = Record<string, unknown>;
/** watcher 和等待腳本分開登記，才不會互相擠掉 */
type Slot = "watcher" | "wait";
interface Session {
  sid: string;
  at: string;
  kind: Slot;
}
/** 叫醒一次之後，成員資料上變了什麼 */
export interface WakeCount {
  wake_day: string;
  wake_count: number;
  wake_at: number;
  last_seen_at: number;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  peopleMap(ctx: RequestScope, needed?: string[]): Promise<People>;
  projectsOf(person: ApiEnv["Variables"]["me"]): string[];
  PROJECTS: string[];
  direct: Pick<DirectMessages, "write" | "findNotice">;
  /** 更新記憶體裡的成員資料，不用等下次重讀 */
  noteWake(id: string, count: WakeCount): void;
  invalidateTeam(): void;
}

const oneOf = (value: unknown, known: string[]) =>
  known.find((item) => item === value) ?? "unknown";
const oneLine = (value: unknown, max: number) =>
  typeof value === "string"
    ? value
        .replace(/[\r\n]+/g, " ")
        .trim()
        .slice(0, max)
    : null;
const wholeNumber = (value: unknown) =>
  Math.max(0, Math.floor(Number(value) || 0));
const timeOf = (value: unknown) =>
  typeof value === "string" ? Date.parse(value) : Number.NaN;

export function aiPresence({
  orm,
  readJson,
  nowIso,
  getJson,
  setJson,
  peopleMap,
  projectsOf,
  PROJECTS,
  direct,
  noteWake,
  invalidateTeam,
}: Deps) {
  function readAi(c: Context<ApiEnv>, message: string) {
    const me = c.get("me");
    if (me.kind !== "ai") throw new ApiError(403, "FORBIDDEN", message);
    return me;
  }
  /** 舊版腳本不送內容 */
  const readOptional = (c: Context<ApiEnv>): Promise<Body> =>
    readJson(c.req.raw).catch(() => ({}));
  /** Codex 混合模式的等待腳本共用 watcher 的登記，用 slot 說明 */
  const slotOf = (c: Context<ApiEnv>, body: Body): Slot =>
    body.slot === "watcher" ||
    c.req.raw.headers.get("X-Aigile-Source") === "watcher"
      ? "watcher"
      : "wait";
  const keyOf = (id: string, slot: Slot) =>
    slot === "watcher" ? `online-watcher:${id}` : `online:${id}`;
  /** 目前登記的對話。改版前的資料沒有 kind，分不出是誰寫的，不算 */
  async function readSession(id: string, slot: Slot) {
    const session = (await getJson(keyOf(id, slot))) as Session | null;
    return session?.kind ? session : null;
  }

  const routes = new Hono<ApiEnv>()
    // 啟動時登記。同一個 AI 只留最後登記的對話，舊的那個不再叫醒
    .post("/api/me/online", async (c) => {
      const me = readAi(c, "只有 AI 的等待腳本會登記。");
      const body = await readJson(c.req.raw);
      const sid = String(body.sid || "");
      if (!SESSION_ID.test(sid)) throw invalid("sid 需為 8～64 個英數字或 -");
      const slot = slotOf(c, body);
      const before = await readSession(me.id, slot);
      const session: Session = { sid, at: nowIso(), kind: slot };
      await setJson(keyOf(me.id, slot), session);
      return c.json({
        ok: true,
        previous: before?.sid && before.sid !== sid ? { at: before.at } : null,
      });
    })
    // 叫醒之前核對：還是不是登記的那一個。不算叫醒
    .post("/api/me/wake-check", async (c) => {
      const me = readAi(c, "只有 AI 的等待腳本與 watcher 會檢查待命身分。");
      const body = await readOptional(c);
      const sid = String(body.sid || "");
      const session = SESSION_ID.test(sid)
        ? await readSession(me.id, slotOf(c, body))
        : null;
      if (!session?.sid)
        return c.json({ ok: false, superseded: false, registered: false });
      return c.json(
        session.sid === sid
          ? { ok: true, superseded: false, registered: true }
          : { ok: false, superseded: true, since: session.at },
      );
    })
    // 叫醒了一次。sid 對不上就是被新的對話取代，不算
    .post("/api/me/wake", async (c) => {
      const me = readAi(c, "只有 AI 的等待腳本與 watcher 會回報叫醒次數。");
      const body = await readOptional(c);
      const sid = String(body.sid || "");
      const session = sid ? await readSession(me.id, slotOf(c, body)) : null;
      if (session?.sid && session.sid !== sid)
        return c.json({ superseded: true, since: session.at });
      if (body.dryRun === true || body.phase === "preflight")
        return c.json({ ok: true, superseded: false });
      const now = Date.now();
      const day = wakeDay(now);
      const { wake_day, wake_count } = participants;
      // last_seen_at 一起更新，其他份程式才讀得到新的次數
      const changes = { wake_day: day, wake_at: now, last_seen_at: now };
      const [{ count }] = await orm
        .update(participants)
        .set({
          ...changes,
          wake_count: sql`case when ${wake_day} = ${day} then ${wake_count} + 1 else 1 end`,
        })
        .where(eq(participants.id, me.id))
        .returning({ count: wake_count });
      noteWake(me.id, { ...changes, wake_count: count });
      invalidateTeam();
      return c.json({
        wakesToday: count,
        lastWakeAt: new Date(now).toISOString(),
      });
    })
    // 叫醒到上限：平台私訊所屬的人，不看專案有沒有開私訊；一天只通知一次
    .post("/api/me/wake-cap", async (c) => {
      const me = readAi(c, "只有 AI 的 watcher 會回報叫醒上限。");
      const body = await readJson(c.req.raw);
      const ownerId = me.owner_id ?? "";
      const people = await peopleMap(c.get("ctx"), ownerId ? [ownerId] : []);
      const human = people.get(ownerId);
      if (human?.status !== "active")
        return c.json({ notified: false, reason: "沒有所屬人類" });
      const now = Date.now();
      const requestId = `wakecap_${me.id}_${wakeDay(now)}`;
      if (await direct.findNotice(requestId))
        return c.json({ notified: false, duplicate: true });
      const until = timeOf(body.until);
      const resumes = Number.isNaN(until)
        ? ""
        : `到 ${taipei(until).slice(11, 16)} 自動恢復`;
      // 給人看的，不寫 watcher、環境變數名
      const text = `[通知] ${me.name} ${body.kind === "每天" ? "今天" : "這一小時"}被叫醒太多次（${wholeNumber(body.max)} 次），先暫停${resumes}，目前有 ${wholeNumber(body.pending)} 則等它處理。急的話到它的電腦叫它看一下；常常這樣請找工程師調高上限。今天不再提醒。`;
      await direct.write({
        human,
        ai: me,
        from: "system",
        text,
        project: projectsOf(me).find((id) => PROJECTS.includes(id)) ?? null,
        requestId,
      });
      return c.json({ notified: true });
    })
    // watcher 是否正常，「我的 AI」顯示用。不含秘密、訊息或程式碼
    .post("/api/me/runtime", async (c) => {
      const me = readAi(c, "只有 AI 的 watcher 會回報運行狀態。");
      const body = await readJson(c.req.raw);
      const runtime = {
        transport: oneOf(body.transport, TRANSPORTS),
        transportMode: oneOf(body.transportMode, TRANSPORT_MODES),
        session: oneOf(body.session, SESSIONS),
        wakeCapUntil: Number.isNaN(timeOf(body.wakeCapUntil))
          ? null
          : body.wakeCapUntil,
        circuitOpen: !!body.circuitOpen,
        unackedAttention: Math.min(999, wholeNumber(body.unackedAttention)),
        lastOutcome: oneLine(body.lastOutcome, 40),
        lastError: oneLine(body.lastError, 160),
        updatedAt: nowIso(),
      };
      await setJson(runtimeKey(me.id), runtime);
      return c.json({ ok: true, runtime });
    });
  return { routes };
}
