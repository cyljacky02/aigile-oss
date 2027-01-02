// 知識庫底層：把放進知識庫的文件抽字、分段（kb_chunks），讓人和 AI 搜得到、分段讀。知識頁和整理卡在 kb-pages.ts
// 只有 in_kb＝1 的文件才抽字、整理、被搜；一般專案文件只存原檔
import {
  and,
  asc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  ne,
  not,
  or,
  sql,
} from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { anyOf, type Orm, failureOf } from "../db/client.ts";
import { card_attachments, cards, docs, kb_chunks } from "../db/schema.ts";
import {
  extractChunks,
  KB_MAX_CHARS_PER_DOC,
  KB_TEXT_EXTS,
} from "./kb-extract.ts";
import { kbTerms, likeArg, rankChunks, snippet } from "./kb-search.ts";
import type { kbPages } from "./kb-pages.ts";

export type Doc = typeof docs.$inferSelect;
export interface DocStorage {
  put(
    key: string,
    bytes: Uint8Array,
    about: { mime: string; name: string },
  ): Promise<unknown>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<unknown>;
}

/** 全站最多幾個字，超過的新文件只存原檔 */
const KB_MAX_TOTAL_CHARS = 50_000_000;
/** 專案超過這麼多段就不搜：每次都要整個掃過 */
const KB_MAX_PROJECT_CHUNKS = 20_000;
const STUCK_MS = 10 * 60_000; // 抽字中超過 10 分鐘還沒結束（背景工作被停掉）就當失敗，排程會再試一次，也可以補建索引
/** kb_status：被中斷過，正在試第二次。又中斷就不再自動試，免得一份會讓伺服器當掉的檔案每次開機都再來一次 */
const SECOND_TRY = "pending_again";
/** 排程一次最多接手幾份 */
const CATCH_UP = 10;
const PDF_NOTE =
  "這台伺服器沒有裝 PDF 抽字套件，請執行 npm install；或讓 AI 整理";
const NOTES: Record<string, string> = {
  pending: "還在抽字，請稍後再讀",
  original:
    "這份只有原檔（例如圖片）：請下載原檔用你自己的讀檔工具打開；讀不了就照實寫「無法讀取」",
  secret: "含疑似密鑰，未建立索引：不提供文字",
  failed: "抽字失敗：請專案負責人／管理員按「補建索引」重試",
  full: "全站知識庫字數已滿，這份沒有抽字",
  none: "舊文件還沒建索引：請專案負責人／管理員按「補建索引」",
  off: "這份是一般專案文件，不在知識庫、沒有抽字：本機轉接腳本會把原檔下載下來（localPath），請用你自己的讀檔工具讀全文；讀不了就照實寫「無法讀取」",
};

export const hasText = (doc: Pick<Doc, "ext">) =>
  KB_TEXT_EXTS.includes(doc.ext);
/** 放進知識庫時的狀態：要抽字的先標抽字中，其他（圖片）只有原檔 */
export const firstStatus = (doc: Pick<Doc, "ext">) =>
  hasText(doc) ? "pending" : "original";
export const downloadUrl = (doc: Pick<Doc, "id" | "project">) =>
  `/api/projects/${encodeURIComponent(doc.project)}/docs/${doc.id}`;
/** pending 抽字中／indexed 已抽字／original 只有原檔／secret 含疑似密鑰／failed 抽字失敗／full 全站字數已滿／none 舊文件還沒建／off 不在知識庫 */
function stateOf(doc: Doc) {
  if (!doc.in_kb) return "off";
  if (doc.kb_status === "pending" || doc.kb_status === SECOND_TRY)
    return Date.now() - Date.parse(doc.kb_at || "0") > STUCK_MS
      ? "failed"
      : "pending";
  if (doc.kb_status === "pdf_package_missing") return "original";
  return doc.kb_status || "none";
}
/** 文件回應裡的 kb */
export const kbView = (doc: Doc) => ({
  inKb: !!doc.in_kb,
  status: stateOf(doc),
  ...(doc.in_kb && doc.kb_status === "pdf_package_missing"
    ? { note: PDF_NOTE }
    : {}),
  chunks: doc.kb_chunks || 0,
  chars: doc.kb_chars || 0,
  truncated: !!doc.kb_truncated,
});
/** 為什麼沒有文字可以讀 */
function noteOf(doc: Doc, state: string) {
  if (state === "original" && doc.kb_status === "pdf_package_missing")
    return PDF_NOTE;
  if (state === "original" && doc.ext === "pdf")
    return "這份 PDF 抽不到字，要讓 AI 整理才搜得到";
  return NOTES[state] || NOTES.none;
}

/** 卡片附件跟著卡片的權限走：人看不到別專案卡片的，AI 另外看不到只給人看的和人類紀錄 */
export function visibleDocs(orm: Orm, kind: Person["kind"]) {
  const otherProject = ne(cards.project, docs.project);
  return not(
    attachedTo(
      orm,
      kind === "human" ? otherProject : or(otherProject, onlyForHumans),
    ),
  );
}
const onlyForHumans = or(
  eq(card_attachments.human_only, 1),
  eq(cards.type, "人類紀錄"),
);
const attachedTo = (orm: Orm, condition: typeof onlyForHumans) =>
  sql`exists (${orm
    .select({ id: card_attachments.doc_id })
    .from(card_attachments)
    .innerJoin(cards, eq(cards.seq, card_attachments.card_seq))
    .where(and(eq(card_attachments.doc_id, docs.id), condition))})`;

export interface KbDeps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  nowIso(): string;
  docStorage?: DocStorage | null;
  findSecret(text: string): Promise<unknown>;
  /** 這個請求提交之後才做，用自己的交易 */
  background(work: () => Promise<unknown>): void;
  kbManager(ctx: RequestScope, me: Person, project: string): Promise<boolean>;
  kbHooks: ReturnType<typeof kbPages>["hooks"];
  kbMaxTotalChars?: number;
  kbMaxProjectChunks?: number;
}
/** docs.ts 給的：權限、讀一份文件、記專案異動 */
interface DocHelpers {
  memberProject(c: Context<ApiEnv>): string;
  writableProject(c: Context<ApiEnv>): Promise<string>;
  store(): DocStorage;
  docOf(c: Context<ApiEnv>, project: string, id: string): Promise<Doc>;
  addEvent(project: string, me: Person, text: string): Promise<void>;
}

export function kbIndex(
  {
    orm,
    readJson,
    randId,
    nowIso,
    findSecret,
    background,
    kbManager,
    kbHooks,
    kbMaxTotalChars = KB_MAX_TOTAL_CHARS,
    kbMaxProjectChunks = KB_MAX_PROJECT_CHUNKS,
  }: KbDeps,
  { memberProject, writableProject, store, docOf, addEvent }: DocHelpers,
) {
  async function managerOnly(
    c: Context<ApiEnv>,
    project: string,
    what: string,
  ) {
    if (!(await kbManager(c.get("ctx"), c.get("me"), project)))
      throw new ApiError(
        403,
        "FORBIDDEN",
        `只有專案負責人或群組管理員能${what}`,
      );
  }
  const inKb = (project: string) =>
    and(eq(docs.project, project), isNull(docs.deleted_at), eq(docs.in_kb, 1));

  // ---------- 抽字 ----------
  async function setStatus(
    id: string,
    kb_status: string,
    { chunks = 0, chars = 0, truncated = false } = {},
  ) {
    await orm
      .update(docs)
      .set({
        kb_status,
        kb_chunks: chunks,
        kb_chars: chars,
        kb_truncated: truncated ? 1 : 0,
        kb_at: nowIso(),
      })
      .where(eq(docs.id, id));
  }
  const removeChunks = async (...ids: string[]) => {
    await orm.delete(kb_chunks).where(anyOf(kb_chunks.doc_id, ids));
  };
  /** 抽字並寫入 kb_chunks（舊的先刪）。by：誰放進知識庫（負責人／管理員放的才自動排整理卡） */
  async function indexDoc(doc: Doc, bytes: Uint8Array, by?: Person) {
    try {
      await removeChunks(doc.id);
      if (!hasText(doc)) return await setStatus(doc.id, "original");
      const found = await extractChunks(doc.ext, bytes, KB_MAX_CHARS_PER_DOC);
      if (!found?.chunks) {
        await setStatus(doc.id, found?.originalReason || "original");
        await kbHooks.afterIndex(doc.id, by);
        return;
      }
      const { chunks, chars, truncated } = found;
      const [{ used }] = await orm
        .select({
          used: sql`coalesce(sum(${docs.kb_chars}), 0)`.mapWith(Number),
        })
        .from(docs)
        .where(
          and(isNull(docs.deleted_at), eq(docs.in_kb, 1), ne(docs.id, doc.id)),
        );
      if (used + chars > kbMaxTotalChars)
        return await setStatus(doc.id, "full");
      if (
        await findSecret(
          chunks
            .map(({ section, content }) => `${section}\n${content}`)
            .join("\n"),
        )
      )
        return await setStatus(doc.id, "secret");
      const [still] = await orm
        .select({ id: docs.id })
        .from(docs)
        .where(and(inKb(doc.project), eq(docs.id, doc.id)));
      if (!still) return; // 抽字期間被刪掉或移出知識庫了
      const at = nowIso();
      const rows = chunks.map(({ section, content }, idx) => ({
        id: randId("kbc"),
        project: doc.project,
        doc_id: doc.id,
        idx,
        section,
        content,
        doc_sha256: doc.sha256,
        created_at: at,
      }));
      // 一次多段，減少來回
      for (let i = 0; i < rows.length; i += 50)
        await orm.insert(kb_chunks).values(rows.slice(i, i + 50));
      await setStatus(doc.id, "indexed", {
        chunks: rows.length,
        chars,
        truncated,
      });
      await kbHooks.afterIndex(doc.id, by); // 負責人／管理員放進知識庫的自動排進整理卡
    } catch (error) {
      console.error(`kb index ${doc.id} failed:`, failureOf(error));
      await removeChunks(doc.id).catch(() => {});
      await setStatus(doc.id, "failed").catch(() => {});
    }
  }
  /** 從原檔抽字；原檔讀不到就標失敗 */
  async function indexStored(doc: Doc, by?: Person) {
    const bytes = await store()
      .get(`docs/${doc.id}`)
      .catch(() => null);
    if (bytes) await indexDoc(doc, bytes, by);
    else await setStatus(doc.id, "failed");
  }
  /**
   * 伺服器停掉時抽到一半的，再試一次。先記成第二次並提交，才開始抽。
   * 誰放進知識庫的沒有記，整理卡照上傳的人的資格排。回傳接手幾份
   */
  async function catchUp() {
    const before = new Date(Date.now() - STUCK_MS).toISOString();
    const isStuck = and(
      eq(docs.kb_status, "pending"),
      lt(docs.kb_at, before),
      eq(docs.in_kb, 1),
      isNull(docs.deleted_at),
    );
    const stuck = orm
      .select({ id: docs.id })
      .from(docs)
      .where(isStuck)
      .orderBy(asc(docs.kb_at))
      .limit(CATCH_UP);
    const claimed = await orm
      .update(docs)
      .set({ kb_status: SECOND_TRY, kb_at: nowIso() })
      .where(and(isStuck, inArray(docs.id, stuck)))
      .returning();
    for (const doc of claimed) background(() => indexStored(doc));
    return claimed.length;
  }
  /** 剛上傳到知識庫的：背景抽字，或直接排整理卡 */
  const indexUpload = (doc: Doc, bytes: Uint8Array, by: Person) =>
    background(() =>
      hasText(doc) ? indexDoc(doc, bytes, by) : kbHooks.afterIndex(doc.id, by),
    );

  const PROJECT = "/api/projects/:id";
  const routes = new Hono<ApiEnv>()
    // 搜尋原文段落：空白切最多 5 個詞，每個詞都要出現，取 1,000 筆候選再排序。單一專案太多段就不搜（掃描的成本）
    .get(`${PROJECT}/kb/search`, async (c) => {
      const project = memberProject(c);
      const query = new URL(c.req.url).searchParams;
      const q = (query.get("q") || "").trim();
      if (q.length < 2 || q.length > 100) throw invalid("q 需為 2～100 字");
      const limit = Math.min(Math.max(Number(query.get("limit")) || 8, 1), 100);
      const scope = query.get("scope") || "all";
      if (!["all", "pages", "docs"].includes(scope))
        throw invalid("scope 只能是 all、pages、docs");
      const terms = kbTerms(q);
      // 知識頁排在原文前面（整理過的比較好讀）
      const pages =
        scope === "docs" ? [] : await kbHooks.searchPages(project, terms);
      const found = {
        project,
        q,
        terms,
        pages: pages.slice(0, limit),
        pageTotal: pages.length,
      };
      if (scope === "pages") return c.json({ ...found, items: [], total: 0 });
      const indexed = await orm
        .select({ id: docs.id, name: docs.name, chunks: docs.kb_chunks })
        .from(docs)
        .where(and(inKb(project), eq(docs.kb_status, "indexed")));
      const total = indexed.reduce((sum, { chunks }) => sum + chunks, 0);
      if (total > kbMaxProjectChunks)
        throw new ApiError(
          409,
          "KB_TOO_MANY",
          `這個專案的文件太多（${total} 段，上限 ${kbMaxProjectChunks} 段），請縮小範圍：刪掉不用的文件，或請管理員評估改用全文索引`,
        );
      const rows = total
        ? await orm
            .select()
            .from(kb_chunks)
            .where(
              and(
                eq(kb_chunks.project, project),
                ...terms.map((term) =>
                  or(
                    ilike(kb_chunks.content, likeArg(term)),
                    ilike(kb_chunks.section, likeArg(term)),
                  ),
                ),
              ),
            )
            .limit(1000)
        : [];
      const names = new Map(indexed.map(({ id, name }) => [id, name]));
      const ranked = rankChunks(
        rows.filter((row) => names.has(row.doc_id)),
        terms,
        names,
      );
      return c.json({
        ...found,
        total: ranked.length,
        ...(rows.length >= 1000 ? { more: true } : {}),
        items: ranked.slice(0, limit).map((row) => ({
          kind: "doc",
          docId: row.doc_id,
          docName: names.get(row.doc_id),
          idx: row.idx,
          section: row.section,
          snippet: snippet(row.content, terms),
          score: row.score,
        })),
      });
    })
    // 分段讀抽出的文字：from（段落序號）、limit（最多 20）。沒抽字的回原因；只有原檔的給下載網址，AI 自己讀
    .get(`${PROJECT}/docs/:docId/text`, async (c) => {
      const project = memberProject(c);
      const doc = await docOf(c, project, c.req.param("docId"));
      const status = stateOf(doc);
      const base = {
        docId: doc.id,
        name: doc.name,
        ext: doc.ext,
        status,
        totalChunks: doc.kb_chunks || 0,
      };
      if (status !== "indexed")
        return c.json({
          ...base,
          items: [],
          note: noteOf(doc, status),
          ...(["original", "off"].includes(status)
            ? { original: true, downloadUrl: downloadUrl(doc) }
            : {}),
        });
      const query = new URL(c.req.url).searchParams;
      const whole = (name: string) =>
        Number.parseInt(query.get(name) ?? "", 10);
      const from = Math.max(whole("from") || 0, 0);
      const limit = Math.min(Math.max(whole("limit") || 5, 1), 20);
      const items = await orm
        .select({
          idx: kb_chunks.idx,
          section: kb_chunks.section,
          content: kb_chunks.content,
        })
        .from(kb_chunks)
        .where(
          and(
            eq(kb_chunks.project, project),
            eq(kb_chunks.doc_id, doc.id),
            gte(kb_chunks.idx, from),
          ),
        )
        .orderBy(asc(kb_chunks.idx))
        .limit(limit);
      const next = (items.at(-1)?.idx ?? from - 1) + 1;
      return c.json({
        ...base,
        from,
        items,
        ...(next < doc.kb_chunks ? { nextFrom: next } : {}),
        ...(doc.kb_truncated
          ? {
              truncated: true,
              note: `超過 ${KB_MAX_CHARS_PER_DOC.toLocaleString()} 字，後面沒有抽字；要讀全文請下載原檔`,
            }
          : {}),
      });
    })
    // 補建索引：{ docId? }。不帶 docId＝這個專案還沒建、失敗、卡住的，一次最多 10 份，背景逐份處理
    .post(`${PROJECT}/kb/reindex`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      store();
      await managerOnly(c, project, "補建索引");
      const body: Record<string, unknown> = await readJson(c.req.raw).catch(
        () => ({}),
      );
      const one = body.docId
        ? await docOf(c, project, String(body.docId))
        : null;
      if (one && !one.in_kb)
        throw new ApiError(
          409,
          "KB_NOT_IN",
          `「${one.name}」不在知識庫，不抽字；要搜得到請先加入知識庫`,
        );
      const waiting = one
        ? [one]
        : (
            await orm
              .select()
              .from(docs)
              .where(inKb(project))
              .orderBy(asc(docs.created_at))
          ).filter((doc) => ["none", "failed"].includes(stateOf(doc)));
      const batch = waiting.slice(0, 10);
      for (const doc of batch) await setStatus(doc.id, firstStatus(doc));
      background(async () => {
        for (const doc of batch) if (hasText(doc)) await indexStored(doc, me);
      });
      if (batch.length)
        await addEvent(
          project,
          me,
          `${me.name} 補建知識庫索引（${batch.length} 份）`,
        );
      return c.json({
        started: batch.length,
        remaining: waiting.length - batch.length,
      });
    })
    // 加入／移出知識庫：{ docIds（1～20 份）, action: 'add' | 'remove' | 'stop', curate }
    // add 帶 curate:false＝只抽字不整理；stop＝已在知識庫的改成不整理（已寫的頁留著，不再自動排整理）
    // 加入：背景抽字，抽完排進整理卡；移出：刪抽出的段落、清整理排程，引用它的知識頁標「來源已移出知識庫」（原檔留著）
    .post(`${PROJECT}/kb/docs`, async (c) => {
      const me = c.get("me");
      const project = await writableProject(c);
      store();
      const { action, curate, docIds } = await readJson(c.req.raw);
      if (action !== "add" && action !== "remove" && action !== "stop")
        throw invalid(
          "action 只能是 add（加入知識庫）、remove（移出知識庫）或 stop（改成不整理）",
        );
      if (curate !== undefined && typeof curate !== "boolean")
        throw invalid(
          "curate 要是 true（讓 AI 整理，預設）或 false（只抽字不整理）",
        );
      await managerOnly(
        c,
        project,
        {
          add: "把文件加入知識庫",
          remove: "把文件移出知識庫",
          stop: "把文件改成不整理",
        }[action],
      );
      const ids = [...new Set(Array.isArray(docIds) ? docIds.map(String) : [])];
      if (!ids.length || ids.length > 20)
        throw invalid("docIds 要 1～20 份文件");
      const chosen = (
        await orm
          .select()
          .from(docs)
          .where(
            and(
              eq(docs.project, project),
              isNull(docs.deleted_at),
              anyOf(docs.id, ids),
              not(attachedTo(orm, onlyForHumans)),
            ),
          )
          .orderBy(asc(docs.created_at))
      ) // 照上傳順序排整理卡
        .filter((doc) =>
          action === "stop"
            ? doc.in_kb && doc.kb_org !== "off"
            : !!doc.in_kb !== (action === "add"),
        );
      const done = chosen.map(({ id }) => id);
      const result = {
        action,
        done,
        skipped: ids.filter((id) => !done.includes(id)),
      };
      if (!chosen.length) return c.json(result);
      const setAll = (values: Partial<Doc>) =>
        orm.update(docs).set(values).where(anyOf(docs.id, done));
      if (action === "stop") await setAll({ kb_org: "off", kb_card: null });
      else if (action === "add") {
        await setAll({ in_kb: 1, kb_org: curate === false ? "off" : null });
        for (const doc of chosen) await setStatus(doc.id, firstStatus(doc));
        background(async () => {
          for (const doc of chosen)
            if (hasText(doc)) await indexStored(doc, me);
            else await kbHooks.afterIndex(doc.id, me);
        });
      } else {
        await removeChunks(...done);
        await setAll({
          in_kb: 0,
          kb_status: null,
          kb_chunks: 0,
          kb_chars: 0,
          kb_truncated: 0,
          kb_at: null,
          kb_org: null,
          kb_card: null,
        });
        for (const doc of chosen) await kbHooks.afterRemove(doc, me);
      }
      const what = {
        add: `加入知識庫${curate === false ? "（不整理）" : ""}`,
        remove: "移出知識庫",
        stop: "改成不整理",
      }[action];
      const names = chosen.map(({ name }) => `「${name}」`).join("");
      await addEvent(
        project,
        me,
        `${me.name} 把 ${chosen.length} 份文件${what}：${names}`.slice(0, 500),
      );
      return c.json(result);
    });

  return { routes, managerOnly, indexUpload, removeChunks, catchUp };
}
