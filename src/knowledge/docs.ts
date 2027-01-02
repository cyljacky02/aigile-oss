// 專案文件區：每個專案一個長期保存的文件區（不自動過期），有資料夾（最多兩層）。
// 本體存 docStorage（document-storage.ts），目錄與中繼資料存資料庫的 docs／doc_folders。
// 權限：只有該專案成員看得到（別專案的人一律 404，API 也一樣）；唯讀成員只能看、下載。
// 上傳沿用訊息附件的規則：類型白名單、檔頭比對、Office 巨集檢查、必須聲明不含客戶個資；單檔上限 20 MB。
// 每次上傳、下載、刪除、改名、搬移都記在 file_audit；放檔、改名、搬移、刪除、建資料夾也寫進專案異動紀錄。
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  isNull,
  ne,
  or,
  sum,
} from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type Viewer,
} from "../api.ts";
import { anyOf } from "../db/client.ts";
import {
  card_attachments,
  card_log,
  cards,
  doc_folders as folders,
  docs,
  project_events,
  projects,
} from "../db/schema.ts";
import {
  cleanFileName,
  FileRejected,
  formatBytes,
  inspectFile,
} from "../files/files.ts";
import {
  downloadUrl,
  firstStatus,
  kbIndex,
  kbView,
  visibleDocs,
  type Doc,
  type KbDeps,
} from "./kb-index.ts";
import { likeArg } from "./kb-search.ts";
import { keepSoFar, outsideTransaction } from "../request-transaction.ts";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 9 * 1024 * 1024 * 1024; // 全部專案合計（DOC_MAX_TOTAL_MB 可調）
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 卡片附件
const FOLDER_DEPTH = 2;
const USAGE_MS = 10 * 60_000;
/** 放卡片附件的資料夾，代號都用這個開頭；只能由卡片指定，不能自己選或改 */
const CARD_FILES = "card-files:";

type Folder = typeof folders.$inferSelect;
type Card = Pick<
  typeof cards.$inferSelect,
  "seq" | "project" | "proj_no" | "type"
>;
interface Usage {
  bytes: number;
  workspaces: Map<string, number>;
  at: number;
}

interface Deps extends KbDeps {
  cardSeqByKey(key: string): Promise<number | null>;
  cardKey(card: Card): string | null;
  /** 超過 max 丟 413 */
  readBody(
    req: Request,
    max: number,
    message: string,
    code: string,
  ): Promise<Uint8Array>;
  sha256(bytes: Uint8Array): Promise<string>;
  peopleMap(ctx: object): Promise<People>;
  identity(
    person: Person,
    people: People,
  ): { participantId: string; name?: string; memberType?: string };
  projectsOf(person: Person): string[];
  workspaceOf(person: Person): string;
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  assertWritable(me: Viewer, project: string): Promise<void>;
  /** roIn 用的是快取，先載入 */
  loadReadOnly(): Promise<unknown>;
  roIn(person: Person, project: string): boolean;
  /** 記在 file_audit */
  audit(
    action: string,
    me: Person,
    file: (Doc & { declared: number }) | null,
    extra?: {
      name?: string | null;
      size?: number;
      declared?: number;
      detail?: string;
    },
  ): Promise<unknown>;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

const yes = (value: string | null) =>
  ["true", "1", "yes"].includes(String(value).toLowerCase());
const no = (value: string | null) =>
  ["false", "0", "no"].includes(String(value).toLowerCase());
/** undefined＝沒帶；null 或空字串＝最上層 */
const folderIdIn = (value: unknown) =>
  value === undefined
    ? undefined
    : value === null || value === ""
      ? null
      : String(value);
function notCardFiles(id: string | null | undefined) {
  if (id?.startsWith(CARD_FILES)) throw invalid("附件由卡片指定保存位置");
}
function folderName(raw: unknown) {
  const name = String(raw ?? "").trim();
  // eslint-disable-next-line no-control-regex -- 就是要擋控制字元
  if (!name || name.length > 50 || /[\\/\n\r\u0000-\u001f]/.test(name))
    throw invalid("資料夾名稱需為 1～50 字，不可含 / \\ 或換行");
  return name;
}
const folderView = (folder: Folder) => ({
  folderId: folder.id,
  name: folder.name,
  parentId: folder.parent_id || null,
  createdAt: folder.created_at,
  createdBy: folder.created_by,
});

export function projectDocs(deps: Deps) {
  const {
    orm,
    cardSeqByKey,
    cardKey,
    readJson,
    readBody,
    randId,
    nowIso,
    sha256,
    peopleMap,
    identity,
    projectsOf,
    workspaceOf,
    PROJECTS,
    assertWritable,
    loadReadOnly,
    roIn,
    audit,
    docStorage,
    kbManager,
    kbHooks,
    maxFileBytes = MAX_FILE_BYTES,
    maxTotalBytes = MAX_TOTAL_BYTES,
  } = deps;
  const notFound = () =>
    new ApiError(404, "NOT_FOUND", "找不到這個專案的文件區");
  /** 不是這個專案的成員：當作不存在（不透露有這個專案或檔案） */
  function memberProject(c: Context<ApiEnv>) {
    const project = c.req.param("id") ?? "";
    if (
      !PROJECTS.includes(project) ||
      !projectsOf(c.get("me")).includes(project)
    )
      throw notFound();
    return project;
  }
  async function writableProject(c: Context<ApiEnv>) {
    const project = memberProject(c);
    await assertWritable(c.get("me"), project);
    return project;
  }
  function store() {
    if (!docStorage)
      throw new ApiError(
        503,
        "DOCS_DISABLED",
        "此環境沒有專案文件區的儲存空間",
      );
    return docStorage;
  }
  async function addEvent(project: string, me: Person, text: string) {
    await orm
      .insert(project_events)
      .values({ project_id: project, at: nowIso(), actor_id: me.id, text });
  }

  const liveDocs = (project: string) =>
    and(eq(docs.project, project), isNull(docs.deleted_at));
  const liveFolders = (project: string) =>
    and(eq(folders.project, project), isNull(folders.deleted_at));
  async function docOf(c: Context<ApiEnv>, project: string, id: string) {
    const [doc] = await orm
      .select()
      .from(docs)
      .where(
        and(
          liveDocs(project),
          eq(docs.id, id),
          visibleDocs(orm, c.get("me").kind),
        ),
      );
    if (!doc)
      throw new ApiError(
        404,
        "NOT_FOUND",
        "找不到這個文件（可能已刪除，或不在這個專案）",
      );
    return doc;
  }
  /** 是不是卡片附件；附件只有上傳的人能改 */
  async function ownAttachment(me: Person, doc: Doc) {
    const [attachment] = await orm
      .select({ id: card_attachments.doc_id })
      .from(card_attachments)
      .where(eq(card_attachments.doc_id, doc.id));
    if (attachment && doc.uploader_id !== me.id)
      throw new ApiError(403, "FORBIDDEN", "只有上傳者可以修改附件");
    return !!attachment;
  }
  async function folderOf(project: string, id: string) {
    const [folder] = await orm
      .select()
      .from(folders)
      .where(and(liveFolders(project), eq(folders.id, id)));
    if (!folder)
      throw new ApiError(
        404,
        "FOLDER_NOT_FOUND",
        "找不到這個資料夾（可能已刪除，或不在這個專案）",
      );
    return folder;
  }
  /** 紀錄裡顯示的路徑：「規格/v1」 */
  async function pathOf(project: string, id: string | null) {
    if (!id) return "最上層";
    const [folder] = await orm
      .select()
      .from(folders)
      .where(and(eq(folders.id, id), eq(folders.project, project)));
    if (!folder) return "最上層";
    const [parent] = folder.parent_id
      ? await orm
          .select({ name: folders.name })
          .from(folders)
          .where(eq(folders.id, folder.parent_id))
      : [];
    return parent ? `${parent.name}/${folder.name}` : folder.name;
  }
  async function assertNameFree(
    project: string,
    parentId: string | null,
    name: string,
    except = "",
  ) {
    const [taken] = await orm
      .select({ id: folders.id })
      .from(folders)
      .where(
        and(
          liveFolders(project),
          eq(folders.name, name),
          ne(folders.id, except),
          parentId
            ? eq(folders.parent_id, parentId)
            : isNull(folders.parent_id),
        ),
      );
    if (taken)
      throw new ApiError(409, "NAME_TAKEN", `這裡已經有「${name}」資料夾`);
  }
  const countSubfolders = (id: string) =>
    orm.$count(
      folders,
      and(eq(folders.parent_id, id), isNull(folders.deleted_at)),
    );

  function docView(doc: Doc, people: People) {
    const uploader = people.get(doc.uploader_id);
    return {
      docId: doc.id,
      name: doc.name,
      ext: doc.ext,
      size: doc.size,
      sha256: doc.sha256,
      folderId: doc.folder_id || null,
      uploader: uploader
        ? identity(uploader, people)
        : { participantId: doc.uploader_id },
      createdAt: doc.created_at,
      updatedAt: doc.updated_at,
      downloadUrl: downloadUrl(doc),
      kb: kbView(doc),
    };
  }

  // ---------- 容量 ----------
  // 同一份用量快取保留全站與各工作區的數值，清單輪詢不重複掃文件表
  let usage: Usage | null = null;
  let usageRead: Promise<Usage> | null = null;
  function invalidateUsage() {
    usage = null;
    usageRead = null;
  }
  async function readUsage(): Promise<Usage> {
    const rows = await orm
      .select({
        workspace: projects.workspace_id,
        bytes: sum(docs.size).mapWith(Number),
      })
      .from(docs)
      .leftJoin(projects, eq(projects.id, docs.project))
      .where(isNull(docs.deleted_at))
      .groupBy(projects.workspace_id);
    // 舊備份若有孤立文件，照樣列入全站容量，不歸到任何工作區
    return {
      bytes: rows.reduce((total, { bytes }) => total + (bytes ?? 0), 0),
      workspaces: new Map(
        rows.flatMap(({ workspace, bytes }) =>
          workspace === null ? [] : [[workspace, bytes ?? 0]],
        ),
      ),
      at: Date.now(),
    };
  }
  async function usageFor(add = 0) {
    if (
      usage &&
      Date.now() - usage.at <= USAGE_MS &&
      usage.bytes + add <= maxTotalBytes * 0.9
    )
      return usage;
    const pending = (usageRead ??= readUsage());
    try {
      const snapshot = await pending;
      if (usageRead === pending) usage = snapshot;
      return snapshot;
    } finally {
      if (usageRead === pending) usageRead = null;
    }
  }

  const kb = kbIndex(deps, {
    memberProject,
    writableProject,
    store,
    docOf,
    addEvent,
  });

  /** 分頁清單的篩選：folderId（空字串＝最上層）、q（檔名，找整個專案）、kb=1（只列知識庫）、type=image */
  function pageFilter(query: URLSearchParams) {
    const q = (query.get("q") || "").trim();
    if (q.length > 100) throw invalid("q 最多 100 字");
    const folderId = query.get("folderId");
    return and(
      q
        ? ilike(docs.name, likeArg(q))
        : folderId
          ? eq(docs.folder_id, folderId)
          : folderId === ""
            ? or(isNull(docs.folder_id), eq(docs.folder_id, ""))
            : undefined,
      query.get("kb") === "1" ? eq(docs.in_kb, 1) : undefined,
      query.get("type") === "image"
        ? anyOf(docs.ext, ["png", "jpg", "jpeg"])
        : undefined,
    );
  }
  /** 帶 limit 才分頁 */
  function pageOf(query: URLSearchParams) {
    if (!query.has("limit")) return null;
    const limit = Number(query.get("limit"));
    const offset = Number(query.get("offset") || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw invalid("limit 需為 1～200 的整數");
    if (!Number.isInteger(offset) || offset < 0)
      throw invalid("offset 需為 0 以上的整數");
    return { limit, offset };
  }

  /** 收檔案並檢查；被拒絕的也留稽核 */
  async function readUpload(
    c: Context<ApiEnv>,
    project: string,
    query: URLSearchParams,
    limit: number,
  ) {
    const name = cleanFileName(query.get("name"));
    const declared = yes(query.get("declared")) ? 1 : 0;
    let bytes: Uint8Array = new Uint8Array(0);
    async function rejected(
      status: number,
      code: string,
      message: string,
      size = bytes.length,
    ) {
      await audit("reject", c.get("me"), null, {
        name: name || null,
        size,
        declared,
        detail: `${code}（專案文件 ${project}）`,
      });
      return new ApiError(status, code, message);
    }
    try {
      bytes = await readBody(
        c.req.raw,
        limit,
        `檔案超過 ${limit / 1048576} MB 上限`,
        "FILE_TOO_LARGE",
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 413)
        throw await rejected(
          413,
          error.code,
          error.message,
          Number(c.req.raw.headers.get("content-length")) || limit + 1,
        );
      throw error;
    }
    if (!name)
      throw await rejected(
        400,
        "INVALID_REQUEST",
        "請用 ?name= 提供檔名（含副檔名）",
      );
    try {
      const { ext, mime } = inspectFile(name, bytes, limit);
      return { name, bytes, ext, mime, declared, rejected };
    } catch (error) {
      if (error instanceof FileRejected)
        throw await rejected(error.status, error.code, error.message);
      throw error;
    }
  }
  /** 上傳到卡片上：?cardId=&noteId=。沒帶 cardId 回 null */
  async function attachTo(me: Person, project: string, query: URLSearchParams) {
    const key = query.get("cardId")?.trim();
    if (key === undefined) return null;
    const seq = /^C-\d+$/i.test(key)
      ? Number(key.slice(2)) - 100
      : await cardSeqByKey(key);
    const [card] = await orm
      .select({
        seq: cards.seq,
        project: cards.project,
        proj_no: cards.proj_no,
        type: cards.type,
      })
      .from(cards)
      .where(and(eq(cards.seq, seq ?? -1), eq(cards.project, project)));
    const forHumans = card?.type === "人類紀錄";
    if (!card || (forHumans && me.kind !== "human")) throw notFound();
    if (!query.has("noteId")) return { card, forHumans, noteId: null };
    const [note] = await orm
      .select({ id: card_log.id })
      .from(card_log)
      .where(
        and(
          eq(card_log.id, Number(query.get("noteId")) || -1),
          eq(card_log.card_seq, card.seq),
          eq(card_log.by_id, me.id),
          eq(card_log.via, "紀錄"),
        ),
      );
    if (!note || card.type === "決策") throw notFound(); // 工作、阻塞卡的紀錄也能附檔
    return { card, forHumans, noteId: note.id };
  }
  /** 卡片附件放在「卡片附件／卡號」，沒有就建 */
  async function cardFolder(
    me: Person,
    project: string,
    card: Card,
    at: string,
  ) {
    const root = CARD_FILES + project;
    const id = `${CARD_FILES}${card.seq}:${project}`;
    const made = { project, created_by: me.id, created_at: at };
    await orm
      .insert(folders)
      .values([
        { ...made, id: root, parent_id: null, name: "卡片附件" },
        {
          ...made,
          id,
          parent_id: root,
          name: cardKey(card) || `C-${card.seq + 100}`,
        },
      ])
      .onConflictDoNothing({ target: folders.id });
    return id;
  }

  const DOCS = "/api/projects/:id/docs";
  const FOLDERS = "/api/projects/:id/doc-folders";
  const routes = new Hono<ApiEnv>()
    // 清單。不帶 limit：整個專案的資料夾與文件一次給（給舊用戶端）
    // 帶 limit（1～200）：只回一頁（offset、sort=updated 最近的在前），每筆只帶 uploaderId，名字放 uploaders 一人一份
    .get(DOCS, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = memberProject(c);
      await loadReadOnly();
      const query = new URL(c.req.url).searchParams;
      const page = pageOf(query);
      const people = await peopleMap(ctx);
      const allFolders = await orm
        .select()
        .from(folders)
        .where(liveFolders(project))
        .orderBy(asc(folders.name));
      const visible = and(liveDocs(project), visibleDocs(orm, me.kind));
      const filter = page ? and(visible, pageFilter(query)) : visible;
      const select = orm.select().from(docs).where(filter).$dynamic();
      const list = page
        ? await select
            .orderBy(
              query.get("sort") === "updated"
                ? desc(docs.updated_at)
                : asc(docs.name),
              asc(docs.id),
            )
            .limit(page.limit)
            .offset(page.offset)
        : await select.orderBy(asc(docs.name));
      const groups = await orm
        .select({
          folder: docs.folder_id,
          n: count(),
          bytes: sum(docs.size).mapWith(Number),
        })
        .from(docs)
        .where(visible)
        .groupBy(docs.folder_id);
      const inFolder = new Map(
        groups.flatMap(({ folder, n }) => (folder ? [[folder, n]] : [])),
      );
      const used = await usageFor();
      const marks = await kbHooks.docMarks(project, list); // 已整理／可能過時／排在整理卡
      const views = list.map((doc) => {
        const view = docView(doc, people);
        return { ...view, kb: { ...view.kb, ...marks.get(doc.id) } };
      });
      return c.json({
        project,
        folders: allFolders
          .filter(
            ({ id, parent_id }) =>
              me.kind === "human" ||
              !parent_id?.startsWith(CARD_FILES) ||
              inFolder.has(id),
          )
          .map(folderView),
        items: page
          ? views.map(({ uploader, ...view }) => ({
              ...view,
              uploaderId: uploader.participantId,
            }))
          : views,
        ...(page
          ? {
              uploaders: Object.fromEntries(
                views.map(({ uploader }) => [
                  uploader.participantId,
                  { name: uploader.name, memberType: uploader.memberType },
                ]),
              ),
              total: await orm.$count(docs, filter),
              ...page,
              folderCounts: Object.fromEntries(inFolder),
            }
          : {}),
        projectBytes: groups.reduce(
          (total, { bytes }) => total + (bytes ?? 0),
          0,
        ),
        workspaceUsedBytes: used.workspaces.get(workspaceOf(me)) ?? 0,
        usedBytes: used.bytes,
        limitBytes: maxTotalBytes,
        maxFileBytes,
        maxFolderDepth: FOLDER_DEPTH,
        enabled: !!docStorage,
        canWrite: !roIn(me, project),
        canManageKb: await kbManager(ctx, me, project), // 補建索引
      });
    })
    // 上傳一個檔（原始位元組）：?name=檔名&folderId=&kb=1（declared=true 選填，有帶記在稽核）。多選上傳＝前端一個一個送，各自回成功或失敗原因
    // kb=1＝上傳到知識庫（負責人／管理員才能），會抽字、自動排整理卡；沒帶＝一般專案文件，只存原檔
    // kb=1&curate=0＝照樣抽字、搜得到原文，但不排整理卡（kb_org＝off）
    .post(DOCS, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const files = store();
      const query = new URL(c.req.url).searchParams;
      const toKb = yes(query.get("kb"));
      if (toKb)
        await kb.managerOnly(
          c,
          project,
          "把文件放進知識庫（不帶 kb 會上傳成一般專案文件，再請專案負責人加入）",
        );
      const noCurate = toKb && no(query.get("curate"));
      const attached = await attachTo(me, project, query);
      if (attached && (toKb || query.has("folderId")))
        throw invalid("附件由卡片指定保存位置");
      const { name, bytes, ext, mime, declared, rejected } = await readUpload(
        c,
        project,
        query,
        attached ? Math.min(maxFileBytes, MAX_ATTACHMENT_BYTES) : maxFileBytes,
      );
      const chosen = folderIdIn(query.get("folderId")) ?? null;
      notCardFiles(chosen);
      const id = randId("doc");
      const at = nowIso();
      // 先存本體，再拿寫入的鎖：大檔要存幾百毫秒，不能讓別人等
      const hash = await outsideTransaction(async () => {
        await files.put(`docs/${id}`, bytes, { mime, name });
        return sha256(bytes);
      });
      /** 存檔的時候別人可能改過，資料夾和用量都是存完才看 */
      async function register() {
        if (chosen) await folderOf(project, chosen);
        const before = await usageFor(bytes.length);
        if (before.bytes + bytes.length > maxTotalBytes)
          throw await rejected(
            507,
            "STORAGE_FULL",
            `文件區總容量已達 ${formatBytes(maxTotalBytes)} 上限（已用 ${formatBytes(before.bytes)}），請先刪掉不用的文件`,
          );
        const [doc] = await orm
          .insert(docs)
          .values({
            id,
            project,
            folder_id: attached
              ? await cardFolder(me, project, attached.card, at)
              : chosen,
            name,
            ext,
            mime,
            size: bytes.length,
            sha256: hash,
            uploader_id: me.id,
            created_at: at,
            updated_at: at,
            ...(toKb
              ? {
                  in_kb: 1,
                  kb_status: firstStatus({ ext }),
                  kb_at: at,
                  kb_org: noCurate ? "off" : null,
                }
              : {}),
          })
          .returning();
        if (attached)
          await orm.insert(card_attachments).values({
            doc_id: id,
            card_seq: attached.card.seq,
            note_id: attached.noteId,
            human_only: attached.forHumans ? 1 : 0,
          });
        return { doc, before };
      }
      const { doc, before } = await register().catch(async (error: unknown) => {
        await files.delete(`docs/${id}`).catch(() => {});
        keepSoFar(); // 本體已經存了，拒絕也要刪掉
        throw error;
      });
      // 若期間已重新計算，用量可能已包含這份文件。讓下一次查詢重算，避免再加一次
      if (usageRead || usage !== before) invalidateUsage();
      else {
        const workspace = workspaceOf(me);
        before.bytes += bytes.length;
        before.workspaces.set(
          workspace,
          (before.workspaces.get(workspace) ?? 0) + bytes.length,
        );
      }
      if (toKb) kb.indexUpload(doc, bytes, me);
      await audit("upload", me, { ...doc, declared });
      if (!attached) await kbHooks.afterUpload(doc, me); // 同名新文件取代舊的 → 引用舊文件的知識頁標可能過時
      if (!attached?.forHumans) {
        const where = `到 ${await pathOf(project, doc.folder_id)}`;
        const added = toKb ? `，放進知識庫${noCurate ? "、不整理" : ""}` : "";
        await addEvent(
          project,
          me,
          `${me.name} 上傳文件「${name}」${where}（${formatBytes(bytes.length)}${added}）`,
        );
      }
      return c.json({ doc: docView(doc, await peopleMap(c.get("ctx"))) }, 201);
    })
    .get(`${DOCS}/:docId`, async (c) => {
      const project = memberProject(c);
      const files = store();
      const doc = await docOf(c, project, c.req.param("docId"));
      const bytes = await files.get(`docs/${doc.id}`);
      if (!bytes) throw new ApiError(404, "NOT_FOUND", "文件內容不存在");
      await audit("download", c.get("me"), { ...doc, declared: 1 });
      return new Response(new Uint8Array(bytes), {
        headers: {
          "Content-Type": doc.mime,
          "Content-Length": String(bytes.length),
          "Content-Disposition": `attachment; filename="file.${doc.ext}"; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        },
      });
    })
    // 改名／搬移：{ name?, folderId? }（folderId: null＝搬到最上層）。改名不能換副檔名（類型檢查是照副檔名做的）
    .patch(`${DOCS}/:docId`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const doc = await docOf(c, project, c.req.param("docId"));
      const attachment = await ownAttachment(me, doc);
      const body = await readJson(c.req.raw);
      if (attachment && body.folderId !== undefined)
        throw invalid("卡片附件由卡片指定保存位置");
      const changes: Partial<Doc> = {};
      const notes: string[] = [];
      const auditChange = (action: string, detail: string) =>
        audit(action, me, { ...doc, declared: 1 }, { detail });
      if (body.name !== undefined) {
        let name = cleanFileName(body.name);
        if (!name) throw invalid("name 不可空白");
        const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1].toLowerCase();
        if (ext !== doc.ext) name = `${name}.${doc.ext}`; // 沒寫或寫錯副檔名：補回原本的，不能藉改名換類型
        if (name !== doc.name) {
          changes.name = name;
          notes.push(`改名「${doc.name}」→「${name}」`);
          await auditChange("rename", name);
        }
      }
      const to = folderIdIn(body.folderId);
      notCardFiles(to);
      if (to !== undefined && to !== (doc.folder_id || null)) {
        if (to) await folderOf(project, to);
        changes.folder_id = to;
        const path = await pathOf(project, to);
        notes.push(
          `搬移「${doc.name}」：${await pathOf(project, doc.folder_id)} → ${path}`,
        );
        await auditChange("move", path);
      }
      let saved = doc;
      if (notes.length) {
        [saved] = await orm
          .update(docs)
          .set({ ...changes, updated_at: nowIso() })
          .where(eq(docs.id, doc.id))
          .returning();
        if (!attachment)
          await addEvent(project, me, `${me.name} ${notes.join("；")}`);
      }
      return c.json({ doc: docView(saved, await peopleMap(c.get("ctx"))) });
    })
    .delete(`${DOCS}/:docId`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const files = store();
      const doc = await docOf(c, project, c.req.param("docId"));
      const attachment = await ownAttachment(me, doc);
      await files.delete(`docs/${doc.id}`);
      await orm
        .update(docs)
        .set({ deleted_at: nowIso(), deleted_by: me.id })
        .where(eq(docs.id, doc.id));
      invalidateUsage();
      await kb.removeChunks(doc.id);
      await kbHooks.afterDelete(doc, me); // 引用它的知識頁標可能過時
      await audit("delete", me, { ...doc, declared: 1 });
      if (!attachment)
        await addEvent(
          project,
          me,
          `${me.name} 刪除文件「${doc.name}」（${await pathOf(project, doc.folder_id)}）`,
        );
      return c.json({ ok: true, docId: doc.id });
    })
    // 資料夾：{ name, parentId? }；parentId 只能是第一層資料夾（最多兩層）
    .post(FOLDERS, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const body = await readJson(c.req.raw);
      const name = folderName(body.name);
      const parentId = folderIdIn(body.parentId) ?? null;
      notCardFiles(parentId);
      if (parentId) {
        const parent = await folderOf(project, parentId);
        if (parent.parent_id)
          throw new ApiError(
            400,
            "FOLDER_TOO_DEEP",
            `資料夾最多 ${FOLDER_DEPTH} 層，「${parent.name}」底下不能再建資料夾`,
          );
      }
      await assertNameFree(project, parentId, name);
      const [folder] = await orm
        .insert(folders)
        .values({
          id: randId("dfo"),
          project,
          parent_id: parentId,
          name,
          created_by: me.id,
          created_at: nowIso(),
        })
        .returning();
      await addEvent(
        project,
        me,
        `${me.name} 在 ${await pathOf(project, parentId)} 建資料夾「${name}」`,
      );
      return c.json({ folder: folderView(folder) }, 201);
    })
    // 改名／搬移：{ name?, parentId? }。有子資料夾的只能放最上層（不然會變三層）
    .patch(`${FOLDERS}/:folderId`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const folder = await folderOf(project, c.req.param("folderId"));
      notCardFiles(folder.id);
      const body = await readJson(c.req.raw);
      const name =
        body.name === undefined ? folder.name : folderName(body.name);
      const to = folderIdIn(body.parentId);
      notCardFiles(to);
      const current = folder.parent_id || null;
      const parentId = to === undefined ? current : to;
      if (parentId) {
        const tooDeep = (message: string) =>
          new ApiError(400, "FOLDER_TOO_DEEP", message);
        if (parentId === folder.id) throw tooDeep("資料夾不能放進自己");
        const parent = await folderOf(project, parentId);
        if (parent.parent_id)
          throw tooDeep(
            `資料夾最多 ${FOLDER_DEPTH} 層，「${parent.name}」底下不能再放資料夾`,
          );
        if (await countSubfolders(folder.id))
          throw tooDeep(
            `「${folder.name}」裡面還有資料夾，只能放在最上層（最多 ${FOLDER_DEPTH} 層）`,
          );
      }
      if (name === folder.name && parentId === current)
        return c.json({ folder: folderView(folder) });
      await assertNameFree(project, parentId, name, folder.id);
      const from = await pathOf(project, folder.id);
      const [saved] = await orm
        .update(folders)
        .set({ name, parent_id: parentId })
        .where(eq(folders.id, folder.id))
        .returning();
      await addEvent(
        project,
        me,
        `${me.name} 資料夾 ${from} → ${await pathOf(project, folder.id)}`,
      );
      return c.json({ folder: folderView(saved) });
    })
    // 要先清空（不連帶刪裡面的文件，避免一次誤刪一整批）
    .delete(`${FOLDERS}/:folderId`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      const folder = await folderOf(project, c.req.param("folderId"));
      notCardFiles(folder.id);
      const inside = await orm.$count(
        docs,
        and(eq(docs.folder_id, folder.id), isNull(docs.deleted_at)),
      );
      const subfolders = await countSubfolders(folder.id);
      if (inside || subfolders)
        throw new ApiError(
          409,
          "FOLDER_NOT_EMPTY",
          `「${folder.name}」裡面還有${inside ? ` ${inside} 個文件` : ""}${subfolders ? ` ${subfolders} 個資料夾` : ""}，請先搬走或刪除`,
        );
      const from = await pathOf(project, folder.id);
      await orm
        .update(folders)
        .set({ deleted_at: nowIso(), deleted_by: me.id })
        .where(eq(folders.id, folder.id));
      await addEvent(project, me, `${me.name} 刪除資料夾「${from}」`);
      return c.json({ ok: true, folderId: folder.id });
    });

  return {
    routes: routes.route("/", kb.routes),
    invalidateUsage,
    catchUpKb: kb.catchUp,
  };
}
