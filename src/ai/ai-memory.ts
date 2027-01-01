// AI 的工作記憶：正在做什麼、待辦、讀到哪裡。換電腦或關機後讀回來接著做；有共同專案的人都看得到
import { eq } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { decodeCursor } from "../cursor.ts";
import type { Orm } from "../db/client.ts";
import { ai_state } from "../db/schema.ts";

const MAX_BYTES = 16 * 1024;
const MAX_TEXT = 100;
const MAX_BACKLOG = 20;
const WAKE_MODES = ["watcher", "cron", "manual"];
const EXAMPLE =
  '正確範例：{"currentTask":{"title":"MAIN-12 修登入","stage":"寫測試","cardId":"MAIN-12"},"backlog":[{"title":"MAIN-13 改文案","trigger":"PO 點名","cardId":"MAIN-13"}],"wakeMode":"watcher","messagesCursor":"cur_…","cardsSince":"2026-10-17T12:30:00.000Z"}';
/** 長串英數，看起來像 Token */
const SECRET = /(?:^|[^A-Za-z0-9_-])(?:dv_)?[A-Za-z0-9_-]{43,}/;

type Fields = Record<string, unknown>;
export interface Memory {
  currentTask: {
    title: string;
    stage?: string;
    sha?: string;
    cardId?: string;
  } | null;
  backlog: { title: string; trigger?: string; cardId?: string }[];
  wakeMode?: string;
  /** 訊息讀到哪裡 */
  messagesCursor?: string;
  /** 卡片讀到什麼時候 */
  cardsSince?: string;
}

// ---------- 檢查 ----------
// 型別、格式錯就 400 並附正確範例；太長的截斷、不認得的欄位略過，只提醒
const wrong = (message: string) => invalid(`${message}。${EXAMPLE}`);
const isMissing = (value: unknown) =>
  value === undefined || value === null || value === "";
const isObject = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** ignored：不用提醒，AI 常把讀回來的整份再送一次 */
function warnUnknown(
  value: Fields,
  known: string[],
  where: string,
  warnings: string[],
  ignored?: string,
) {
  const unknown = Object.keys(value).filter(
    (key) => !known.includes(key) && key !== ignored,
  );
  if (unknown.length)
    warnings.push(
      `${where} 不認得欄位 ${unknown.join("、")}，已略過（可用：${known.join("、")}）`,
    );
}
function readText(value: unknown, name: string, warnings: string[]) {
  const text = isMissing(value) ? "" : String(value).trim();
  if (text.length <= MAX_TEXT) return text || undefined;
  warnings.push(`${name} 超過 ${MAX_TEXT} 字，已截斷`);
  return text.slice(0, MAX_TEXT);
}
function readTitle(value: unknown, name: string, warnings: string[]) {
  const title = readText(value, name, warnings);
  if (!title) throw wrong(`${name} 為必填`);
  return title;
}
/** 不能截斷的：卡號、版本 */
function readCode(value: unknown, name: string, max: number) {
  const code = isMissing(value) ? "" : String(value).trim();
  if (code.length > max) throw wrong(`${name} 上限 ${max} 字`);
  return code || undefined;
}
function readCardId(value: unknown, name: string) {
  const cardId = readCode(value, name, 12);
  if (cardId && !/^(?:C|[A-Z]{2,5})-\d+$/.test(cardId))
    throw wrong(`${name} 需為卡號，例如 MAIN-12`);
  return cardId;
}
function readTask(value: unknown, warnings: string[]): Memory["currentTask"] {
  if (value === undefined || value === null) return null;
  if (!isObject(value)) throw wrong("currentTask 需為物件或 null");
  warnUnknown(
    value,
    ["title", "stage", "sha", "cardId"],
    "currentTask",
    warnings,
  );
  const title = readTitle(value.title, "currentTask.title", warnings);
  const stage = readText(value.stage, "currentTask.stage", warnings);
  const sha = readCode(value.sha, "currentTask.sha", 40);
  if (sha && !/^[0-9a-f]{40}$/.test(sha))
    throw wrong("currentTask.sha 需為完整 40 碼");
  const cardId = readCardId(value.cardId, "currentTask.cardId");
  return { title, stage, sha, cardId };
}
function readBacklog(value: unknown, warnings: string[]): Memory["backlog"] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw wrong("backlog 需為陣列");
  if (value.length > MAX_BACKLOG) throw wrong("backlog 最多 20 筆");
  return value.map((item: unknown, i) => {
    const name = `backlog[${i}]`;
    if (!isObject(item))
      throw wrong(`${name} 需為物件 { title, trigger?, cardId? }，不收字串`);
    warnUnknown(item, ["title", "trigger", "cardId"], name, warnings);
    return {
      title: readTitle(item.title, `${name}.title`, warnings),
      trigger: readText(item.trigger, `${name}.trigger`, warnings),
      cardId: readCardId(item.cardId, `${name}.cardId`),
    };
  });
}
function readWakeMode(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const mode = WAKE_MODES.find((known) => known === value);
  if (!mode) throw wrong(`wakeMode 需為：${WAKE_MODES.join("、")}`);
  return mode;
}
/** 只收游標的格式，裡面也要是訊息編號，不能夾帶 Token 或文字 */
function readMessagesCursor(value: unknown) {
  if (isMissing(value)) return undefined;
  if (typeof value !== "string" || !/^cur_[A-Za-z0-9_-]{1,64}$/.test(value))
    throw wrong(
      "messagesCursor 只能存訊息游標（GET /api/messages 回的 nextCursor，cur_ 開頭）",
    );
  try {
    decodeCursor(value);
  } catch {
    throw wrong(
      "messagesCursor 要是 GET /api/messages 回的 nextCursor（解不開或不是訊息編號）",
    );
  }
  return value;
}
function readCardsSince(value: unknown) {
  if (isMissing(value)) return undefined;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z(\|\d+)?$/.test(value) ||
    Number.isNaN(Date.parse(value.split("|")[0]))
  )
    throw wrong(
      "cardsSince 只能存卡片增量時間（ISO 時間或帶 |序號 的 nextSince，例如 2026-10-17T12:30:00.000Z）",
    );
  return value;
}
/** 欄位的順序不能換：跟存著的內容逐字比，一樣就不寫資料庫 */
function readMemory(value: unknown, warnings: string[]): Memory {
  if (!isObject(value)) throw wrong("state 需為 JSON 物件");
  warnUnknown(
    value,
    ["currentTask", "backlog", "wakeMode", "messagesCursor", "cardsSince"],
    "state",
    warnings,
    "updatedAt",
  );
  const memory = {
    currentTask: readTask(value.currentTask, warnings),
    backlog: readBacklog(value.backlog, warnings),
    wakeMode: readWakeMode(value.wakeMode),
    messagesCursor: readMessagesCursor(value.messagesCursor),
    cardsSince: readCardsSince(value.cardsSince),
  };
  const { currentTask: task, backlog } = memory;
  const texts = [
    task?.title,
    task?.stage,
    ...backlog.flatMap(({ title, trigger }) => [title, trigger]),
  ];
  if (texts.some((text) => text && SECRET.test(text)))
    throw new ApiError(
      400,
      "SECRET_LIKE",
      "工作記憶裡有一段看起來像 Token 的長字串；Token 不要寫進工作記憶（大家都看得到）。",
    );
  return memory;
}
/**
 * 只送有變的欄位：物件逐層合併，陣列整個換。
 * 最上層給 null 是清掉那一項，裡層給 null 是刪掉那個子欄位
 */
function merge(old: Fields, changes: Fields, isTop = true): Fields {
  const merged = { ...old };
  for (const [key, value] of Object.entries(changes)) {
    const before = old[key];
    if (value === null && !isTop) delete merged[key];
    else
      merged[key] =
        isObject(value) && isObject(before)
          ? merge(before, value, false)
          : value;
  }
  return merged;
}

/** 存著的內容；壞掉就當成沒有，AI 才能重新寫 */
function parseSaved(text = "null"): Fields {
  try {
    const saved: unknown = JSON.parse(text);
    return isObject(saved) ? saved : {};
  } catch {
    return {};
  }
}

interface Deps {
  orm: Orm;
  readBody(req: Request, max: number, message: string): Promise<Uint8Array>;
  nowIso(): string;
  peopleMap(ctx: RequestScope, needed?: string[]): Promise<People>;
  projectsOf(person: Person): string[];
  workspaceOf(person: Person): string;
  /** 換成在這個工作區的身分 */
  inWorkspace(person: Person, workspace: string): Promise<Person>;
  invalidateTeam(): void;
}

export function aiMemory({
  orm,
  readBody,
  nowIso,
  peopleMap,
  projectsOf,
  workspaceOf,
  inWorkspace,
  invalidateTeam,
}: Deps) {
  async function find(id: string) {
    const [row] = await orm
      .select()
      .from(ai_state)
      .where(eq(ai_state.participant_id, id));
    return row as typeof ai_state.$inferSelect | undefined;
  }
  /** 還沒有工作記憶是 null */
  async function read(id: string) {
    const row = await find(id);
    return row
      ? {
          state: JSON.parse(row.state) as Memory | null,
          updatedAt: row.updated_at,
        }
      : null;
  }
  async function write(id: string, state: string, at: string) {
    const values = { participant_id: id, state, updated_at: at };
    await orm
      .insert(ai_state)
      .values(values)
      .onConflictDoUpdate({ target: ai_state.participant_id, set: values });
  }
  /** 有共同專案才看得到 */
  const canSee = (me: Person, ai: Person) =>
    projectsOf(ai).some((project) => projectsOf(me).includes(project));

  async function readJson(req: Request) {
    const bytes = await readBody(req, MAX_BYTES, "state 超過 16KB");
    try {
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw invalid("JSON 格式錯誤");
    }
  }
  async function save(c: Context<ApiEnv>, isPartial: boolean) {
    const me = c.get("me");
    if (me.kind !== "ai")
      throw new ApiError(
        403,
        "FORBIDDEN",
        "工作記憶是 AI 寫自己的；人類請用網頁查看。",
      );
    let given = await readJson(c.req.raw);
    const current = await find(me.id);
    if (isPartial) {
      if (!isObject(given))
        throw invalid(
          'PATCH 要送 JSON 物件，只放有變的欄位，例：{"currentTask":{"title":"MAIN-12 修登入"}}',
        );
      given = merge(parseSaved(current?.state), given);
    }
    const found: string[] = [];
    const state = readMemory(given, found);
    const warnings = found.length ? { warnings: found } : {};
    const text = JSON.stringify(state);
    if (new TextEncoder().encode(text).length > MAX_BYTES)
      throw invalid("state 超過 16KB");
    if (current?.state === text)
      return c.json({
        state,
        updatedAt: current.updated_at,
        unchanged: true,
        ...warnings,
      });
    const at = nowIso();
    await write(me.id, text, at);
    invalidateTeam();
    return c.json({ state, updatedAt: at, unchanged: false, ...warnings });
  }

  const nothing = { state: null, updatedAt: null };
  const routes = new Hono<ApiEnv>()
    .put("/api/me/state", (c) => save(c, false))
    .patch("/api/me/state", (c) => save(c, true))
    .get("/api/me/state", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai")
        throw new ApiError(403, "FORBIDDEN", "只有 AI 有自己的工作記憶。");
      return c.json((await read(me.id)) ?? nothing);
    })
    .get("/api/participants/:id/state", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      const ai = (await peopleMap(c.get("ctx"), [id])).get(id);
      if (ai?.kind !== "ai" || ai.status !== "active")
        throw new ApiError(404, "NOT_FOUND", "找不到這位 AI");
      if (!canSee(me, await inWorkspace(ai, workspaceOf(me))))
        throw new ApiError(
          403,
          "PROJECT_FORBIDDEN",
          "這位 AI 不屬於你的專案，看不到它的工作記憶。",
        );
      return c.json((await read(ai.id)) ?? nothing);
    });
  return { routes, read, write, canSee };
}
export type AiMemory = ReturnType<typeof aiMemory>;
