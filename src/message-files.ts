// 訊息附件：上傳、掛到訊息、下載、刪除、到期清除。每個動作都記稽核，被擋下的上傳也記
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "./api.ts";
import { anyOf, fromText, type Orm } from "./db/client.ts";
import {
  files,
  messages,
  participants,
  review_change_parts,
} from "./db/schema.ts";
import type { Audit } from "./file-audit.ts";
import type { FileTtl } from "./file-ttl.ts";
import {
  cleanFileName,
  FileRejected,
  formatBytes,
  inspectFile,
  MAX_FILE_BYTES,
} from "./files.js";

const MAX_PER_MESSAGE = 4;
const MAX_FORM_OVERHEAD = 16 * 1024;
/** 一次最多清幾筆 */
const CLEAN_BATCH = 500;
const HOUR_MS = 3600_000;

export type StoredFile = typeof files.$inferSelect;
interface Storage {
  put(
    key: string,
    bytes: Uint8Array,
    about: { mime: string; name: string },
  ): Promise<unknown>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<unknown>;
}
interface Deps {
  orm: Orm;
  /** 沒有就是這台主機不開放附件 */
  storage?: Storage;
  /** 平台全部附件合計上限 */
  maxTotalBytes: number;
  maxText: number;
  readJson: ReadJson;
  readBody(
    req: Request,
    max: number,
    message: string,
    code: string,
  ): Promise<Uint8Array>;
  randId(prefix: string): string;
  nowIso(): string;
  sha256(bytes: Uint8Array): Promise<string>;
  PROJECTS: string[];
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的，不含管理員看得到的 */
    joined(person: Person): string[];
  };
  workspaceOf(person: Person): string;
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 成員在畫面上的樣子 */
  identity(person: Person, people: People): object;
  canSeeMessage(
    me: Person,
    message: typeof messages.$inferSelect,
  ): Promise<boolean>;
  /** 看得到的訊息：SQL 條件，表的別名是 as */
  messageScope(
    me: Person,
    as: string,
  ): Promise<{ sql: string; args: unknown[] }>;
  createMessage(
    ctx: RequestScope,
    me: Viewer,
    message: {
      text: string;
      requestId: string;
      replyToMessageId?: string;
      recipientIds?: string[];
      audience?: "all";
      project?: string;
    },
    options: { fileId: string; checkProject: true; deliveryCardSeq: null },
  ): Promise<{ message: object }>;
  audit: Audit;
  ttl: Pick<FileTtl, "hoursFor">;
}

/** 「1 小時」「24 小時」「3 天」；不到 1 小時（測試用）寫分鐘 */
function duration(ms: number) {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.round(minutes / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} 分鐘`;
  return hours >= 48 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小時`;
}
/** 照檔案自己的到期時間寫，上傳後管理員改設定也不會寫錯 */
function expiryText(list: StoredFile[]) {
  const [kept, ...others] = new Set(
    list.map((file) => duration(file.expires_at - Date.parse(file.created_at))),
  );
  return others.length ? "依各檔上傳時的保存時間自動刪除" : `${kept}後自動刪除`;
}
const describe = ({ name, size, sha256 }: StoredFile) =>
  `${name}（${formatBytes(size)}，SHA-256 ${sha256.slice(0, 12)}…）`;
const withNote = (note: string, text: string) =>
  `${note ? `${note}\n` : ""}[文件] ${text}`;
const declaration = (list: StoredFile[]) =>
  list.every(({ declared }) => declared) ? "已聲明不含客戶個資；" : "";
const downloadPath = ({ id }: StoredFile) => `/api/files/${id}`;
/** 附檔訊息的內文；每個檔都列下載連結，只讀文字的舊版 AI 也拿得到 */
export const filesText = (note: string, list: StoredFile[]) =>
  withNote(
    note,
    [
      `${list.length} 個檔案（${declaration(list)}${expiryText(list)}）`,
      ...list.map(
        (file, i) =>
          `${i + 1}. ${describe(file)}下載：GET ${downloadPath(file)}`,
      ),
    ].join("\n"),
  );

const isActive = (file: StoredFile) =>
  !file.deleted_at && file.expires_at > Date.now();
/** 對外格式。available：還沒刪除、還沒到期 */
export function fileView(file: StoredFile) {
  return {
    fileId: file.id,
    name: file.name,
    ext: file.ext,
    size: file.size,
    sha256: file.sha256,
    uploaderId: file.uploader_id,
    createdAt: file.created_at,
    expiresAt: new Date(file.expires_at).toISOString(),
    available: isActive(file),
    declared: !!file.declared,
    downloadUrl: downloadPath(file),
  };
}
const notFound = (message: string) => new ApiError(404, "NOT_FOUND", message);
const sizeHeader = (req: Request) =>
  Number(req.headers.get("content-length")) || 0;

export function messageFiles({
  orm,
  storage,
  maxTotalBytes,
  maxText,
  readJson,
  readBody,
  randId,
  nowIso,
  sha256,
  PROJECTS,
  projectsOf,
  workspaceOf,
  assertWritable,
  peopleMap,
  identity,
  canSeeMessage,
  messageScope,
  createMessage,
  audit,
  ttl,
}: Deps) {
  function requireStorage() {
    if (!storage)
      throw new ApiError(503, "FILES_DISABLED", "此環境未啟用上傳文件功能");
    return storage;
  }
  async function find(me: Person, id: string) {
    const [file] = await orm
      .select()
      .from(files)
      .where(and(eq(files.id, id), eq(files.workspace_id, workspaceOf(me))));
    if (!file || !isActive(file))
      throw notFound("檔案不存在、已刪除或已超過保存期限");
    return file;
  }
  async function usedBytes() {
    const [{ used }] = await orm
      .select({
        used: sql`coalesce(sum(${files.size}), 0)`.mapWith(Number),
      })
      .from(files)
      .where(isNull(files.deleted_at));
    return used;
  }

  // ---------- 上傳 ----------
  /** 檢查並存一個檔，還沒掛到訊息；被擋下的也記稽核 */
  async function store(me: Viewer, req: Request, query: URLSearchParams) {
    const name = cleanFileName(query.get("name"));
    const declared = ["true", "1", "yes"].includes(
      String(query.get("declared")).toLowerCase(),
    )
      ? 1
      : 0;
    const project = query.get("project");
    const isKnown = PROJECTS.includes(project ?? "");
    const joined = projectsOf.joined(me);
    async function reject(
      { status, code, message }: FileRejected | ApiError,
      size: number,
    ) {
      await audit("reject", me, null, {
        name: name || null,
        size,
        declared,
        detail: code,
      });
      return new ApiError(status, code, message);
    }
    /** 做這一步；丟出這個狀態的錯誤就記稽核 */
    async function step<Result>(
      status: number,
      size: () => number,
      work: () => Promise<Result>,
    ) {
      try {
        return await work();
      } catch (error) {
        throw error instanceof ApiError && error.status === status
          ? await reject(error, size())
          : error;
      }
    }

    const only = joined.length === 1 ? joined[0] : null;
    const target = isKnown ? project : project === "all" ? null : only;
    await step(
      403,
      () => sizeHeader(req),
      () => assertWritable(me, target),
    );
    const disk = requireStorage();
    const bytes = await step(
      413,
      () => sizeHeader(req) || MAX_FILE_BYTES + 1,
      () =>
        readBody(
          req,
          MAX_FILE_BYTES,
          `檔案超過 ${MAX_FILE_BYTES / 1048576} MB 上限`,
          "FILE_TOO_LARGE",
        ),
    );
    const refuse = (error: FileRejected | ApiError) =>
      reject(error, bytes.length);
    if (!name) throw await refuse(invalid("請用 ?name= 提供檔名（含副檔名）"));
    let kind: { ext: string; mime: string };
    try {
      kind = inspectFile(name, bytes);
    } catch (error) {
      throw error instanceof FileRejected ? await refuse(error) : error;
    }
    const used = await usedBytes();
    if (used + bytes.length > maxTotalBytes)
      throw await refuse(
        new ApiError(
          507,
          "STORAGE_FULL",
          `平台總容量已達 ${formatBytes(maxTotalBytes)} 上限（已用 ${formatBytes(used)}），請等舊檔到期清除後再上傳`,
        ),
      );
    if (isKnown && !projectsOf(me).includes(project ?? ""))
      throw await refuse(
        new ApiError(
          403,
          "PROJECT_FORBIDDEN",
          "你不屬於這個專案，只能上傳到自己的專案或全部專案（project=all）。",
        ),
      );
    if (!project && joined.length > 1)
      throw new ApiError(
        400,
        "PROJECT_REQUIRED",
        "你屬於多個專案，上傳文件要帶 project（查詢參數）；要發給全部專案請帶 project=all。",
      );

    const id = randId("file");
    const workspace = workspaceOf(me);
    const kept = (await ttl.hoursFor(workspace)) * HOUR_MS;
    await disk.put(id, bytes, { mime: kind.mime, name });
    const [file] = await orm
      .insert(files)
      .values({
        id,
        uploader_id: me.id,
        workspace_id: workspace,
        name,
        ext: kind.ext,
        mime: kind.mime,
        size: bytes.length,
        sha256: await sha256(bytes),
        declared,
        created_at: nowIso(),
        expires_at: Date.now() + kept,
      })
      .returning();
    await audit("upload", me, file);
    return file;
  }
  /** 退回卡片：JSON（先上傳再帶 fileIds），或帶一個檔案的表單 */
  async function readReturn(req: Request) {
    const type = req.headers.get("content-type") || "";
    if (!type.toLowerCase().startsWith("multipart/form-data;")) {
      const { reason, version, fileIds } = await readJson(req);
      return { reason, version, fileIds };
    }
    const bytes = await readBody(
      req,
      MAX_FILE_BYTES + MAX_FORM_OVERHEAD,
      "檔案超過上傳上限",
      "FILE_TOO_LARGE",
    );
    const form = await new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": type },
    })
      .formData()
      .catch(() => {
        throw invalid("附件表單格式錯誤");
      });
    const file = form.get("file");
    if (!(file instanceof File)) throw invalid("請選擇附件");
    return {
      reason: form.get("reason"),
      version: form.get("version") ?? undefined,
      file,
      declared: form.get("declared"),
    };
  }
  /** 存表單帶來的檔案 */
  const storeReturnFile = (
    me: Viewer,
    { file, declared }: { file?: unknown; declared?: unknown },
    project: string | null,
  ) => {
    if (!(file instanceof File)) throw invalid("請選擇附件");
    return store(
      me,
      new Request("https://localhost/", { method: "POST", body: file }),
      new URLSearchParams({
        name: file.name,
        declared: String(declared ?? ""),
        project: project || "all",
      }),
    );
  };

  // ---------- 掛到訊息 ----------
  /**
   * 可以掛到訊息的檔：自己上傳、沒過期、還沒掛過。只檢查，不改資料。
   * requestId：重送同一則時，檔案已經掛在那一則上也可以
   */
  async function check(me: Person, fileIds: unknown, requestId = "") {
    if (!Array.isArray(fileIds) || !fileIds.length)
      throw invalid(`fileIds 需為 1～${MAX_PER_MESSAGE} 個 fileId 的陣列`);
    const ids = [...new Set(fileIds.map(String))];
    if (ids.length !== fileIds.length) throw invalid("fileIds 不可重複");
    if (ids.length > MAX_PER_MESSAGE)
      throw new ApiError(
        400,
        "TOO_MANY_FILES",
        `一則訊息最多 ${MAX_PER_MESSAGE} 個檔案`,
      );
    const [sent] = requestId
      ? await orm
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.author_id, me.id),
              eq(messages.request_id, requestId),
            ),
          )
      : [];
    const rows = await orm
      .select()
      .from(files)
      .where(
        and(eq(files.workspace_id, workspaceOf(me)), anyOf(files.id, ids)),
      );
    const byId = new Map(rows.map((file) => [file.id, file]));
    return ids.map((id) => {
      const file = byId.get(id);
      if (!file || file.uploader_id !== me.id || !isActive(file))
        throw notFound(
          `找不到可以掛的檔案 ${id}（要是你自己上傳、還沒過期的）`,
        );
      if (file.message_id && file.message_id !== sent?.id)
        throw new ApiError(
          409,
          "FILE_ALREADY_POSTED",
          `檔案 ${file.name} 已經掛在別的訊息上`,
        );
      return file;
    });
  }
  /** 發訊息時帶 fileIds：檢查檔案，並把內文換成附註加檔案清單 */
  async function attach(me: Person, body: Record<string, unknown>) {
    const trimmed = (value: unknown) =>
      typeof value === "string" ? value.trim() : "";
    const list = await check(me, body.fileIds, trimmed(body.requestId));
    body.text = filesText(trimmed(body.text), list).slice(0, maxText);
    return list.map(({ id }) => id);
  }

  // ---------- 到期 ----------
  async function clean(...conditions: (SQL | undefined)[]) {
    if (!storage) return 0;
    const due = await orm
      .select()
      .from(files)
      .where(
        and(
          isNull(files.deleted_at),
          lte(files.expires_at, Date.now()),
          ...conditions,
        ),
      )
      .orderBy(asc(files.expires_at), asc(files.id))
      .limit(CLEAN_BATCH);
    let cleaned = 0;
    for (const file of due) {
      try {
        await storage.delete(file.id);
        const removed = await orm
          .update(files)
          .set({ deleted_at: nowIso(), deleted_by: "system" })
          .where(and(eq(files.id, file.id), isNull(files.deleted_at)))
          .returning({ id: files.id });
        if (!removed.length) continue;
        await audit("expire", null, file);
        cleaned++;
      } catch (error) {
        // 錯誤內容可能帶檔名，只記代碼
        const { code, name } = error as { code?: string; name?: string };
        console.error("expired file cleanup failed:", code || name);
      }
    }
    return cleaned;
  }
  /** 排程：刪掉到期的附件，和到期的程式比較內容。回傳刪了幾個附件 */
  async function cleanExpired() {
    const parts = review_change_parts;
    await orm.delete(parts).where(
      sql`${parts}.ctid = any(array(${orm
        .select({ row: sql`ctid` })
        .from(parts)
        .where(lte(parts.expires_at, Date.now()))
        .orderBy(asc(parts.expires_at))
        .limit(CLEAN_BATCH)}))`,
    );
    return clean();
  }
  /** 訊息內容永久刪除之後，跟著的附件也刪掉。column：用什麼找那些訊息 */
  const cleanPurged = (
    workspace: string,
    column: "id" | "clear_id" | "project",
    value: string,
  ) =>
    clean(
      eq(files.workspace_id, workspace),
      exists(
        orm
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.workspace_id, workspace),
              eq(messages[column], value),
              isNotNull(messages.purged_at),
              or(
                eq(messages.id, files.message_id),
                eq(messages.file_id, files.id),
              ),
            ),
          ),
      ),
    );

  const routes = new Hono<ApiEnv>()
    .get("/api/files", async (c) => {
      const me = c.get("me");
      const people = await peopleMap(c.get("ctx"));
      const m = alias(messages, "m");
      const scope = await messageScope(me, "m");
      const rows = await orm
        .select({ file: files, project: m.project })
        .from(files)
        .innerJoin(m, eq(m.id, files.message_id))
        .where(
          and(
            eq(files.workspace_id, workspaceOf(me)),
            isNull(m.deleted_at),
            isNull(files.deleted_at),
            gt(files.expires_at, Date.now()),
            fromText(scope.sql, scope.args),
          ),
        )
        .orderBy(desc(files.created_at));
      return c.json({
        items: rows.map(({ file, project }) => {
          const uploader = people.get(file.uploader_id);
          return {
            ...fileView(file),
            project,
            uploader: uploader ? identity(uploader, people) : null,
          };
        }),
        usedBytes: rows.reduce((sum, { file }) => sum + file.size, 0),
        limitBytes: maxTotalBytes,
        maxFileBytes: MAX_FILE_BYTES,
        enabled: !!storage,
        ttlHours: await ttl.hoursFor(workspaceOf(me)),
      });
    })
    // 上傳並發一則訊息。post=false：只存檔，之後發訊息帶 fileIds；沒掛上訊息的檔下載不到，到期自動刪
    .post("/api/files", async (c) => {
      const me = c.get("me");
      const query = new URL(c.req.url).searchParams;
      const file = await store(me, c.req.raw, query);
      if (query.get("post") === "false")
        return c.json({ file: fileView(file) }, 201);
      const recipientIds = (query.get("recipientIds") || "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const text = withNote(
        (query.get("text") || "").trim(),
        `${describe(file)}\n${declaration([file])}${expiryText([file])}。下載：GET ${downloadPath(file)}`,
      );
      const { message } = await createMessage(
        c.get("ctx"),
        me,
        {
          text: text.slice(0, maxText),
          requestId: `req_file_${file.id}`,
          replyToMessageId: query.get("replyToMessageId") || undefined,
          recipientIds: recipientIds.length ? recipientIds : undefined,
          audience: query.get("audience") === "all" ? "all" : undefined,
          project: query.get("project") || undefined,
        },
        { fileId: file.id, checkProject: true, deliveryCardSeq: null },
      );
      return c.json({ file: fileView(file), message }, 201);
    })
    .get("/api/files/:id", async (c) => {
      const me = c.get("me");
      const disk = requireStorage();
      const file = await find(me, c.req.param("id"));
      const [message] = file.message_id
        ? await orm
            .select()
            .from(messages)
            .where(eq(messages.id, file.message_id))
        : [];
      if (!message || message.deleted_at || !(await canSeeMessage(me, message)))
        throw notFound("找不到檔案");
      const bytes = await disk.get(file.id);
      if (!bytes) throw notFound("檔案內容不存在");
      await audit("download", me, file);
      return new Response(new Uint8Array(bytes), {
        headers: {
          "Content-Type": file.mime,
          "Content-Length": String(bytes.length),
          "Content-Disposition": `attachment; filename="file.${file.ext}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    })
    // 上傳的人，或上傳的 AI 所屬的人
    .delete("/api/files/:id", async (c) => {
      const me = c.get("me");
      const disk = requireStorage();
      const file = await find(me, c.req.param("id"));
      const [uploader] = await orm
        .select({ ownerId: participants.owner_id })
        .from(participants)
        .where(eq(participants.id, file.uploader_id));
      if (me.id !== file.uploader_id && uploader?.ownerId !== me.id) {
        await audit("reject", me, file, { detail: "DELETE_FORBIDDEN" });
        throw new ApiError(
          403,
          "FORBIDDEN",
          "只有上傳者本人或其所屬人類可以刪除",
        );
      }
      await disk.delete(file.id);
      await orm
        .update(files)
        .set({ deleted_at: nowIso(), deleted_by: me.id })
        .where(eq(files.id, file.id));
      await audit("delete", me, file);
      return c.json({ ok: true, fileId: file.id });
    });
  return {
    routes,
    check,
    attach,
    readReturn,
    storeReturnFile,
    cleanExpired,
    cleanPurged,
  };
}
