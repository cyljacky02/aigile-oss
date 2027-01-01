// 知識庫上層：AI 寫的知識頁、整理卡、專案的「知識庫整理 AI」。寫完直接生效，不需核准
// 只有 leader／管理員上傳的才自動開整理卡；文件互相矛盾由整理 AI 發 [需確認] @leader，知識頁顯示「已通知」
// 已整理的文件不重整：只在沒有知識頁、換新版、被退回或 leader 手動勾選時才放進整理卡
import { and, asc, count, eq, ilike, isNull, ne, or } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type ReadJson,
  type Viewer,
} from "../api.ts";
import { anyOf } from "../db/client.ts";
import {
  cards,
  docs,
  kb_pages as pages,
  message_recipients as recipients,
  messages,
  project_events,
} from "../db/schema.ts";
import {
  CLOSED,
  kbOrganizer,
  liveDocs,
  ORGANIZABLE,
  parseList,
  sourcesOf,
  type Card,
  type Doc,
  type OrganizerDeps,
  type Page,
  type Scope,
} from "./kb-organize.ts";
import { likeArg, snippet } from "./kb-search.ts";
import { ROLES } from "../access/roles.ts";

const LIMITS = {
  title: 100,
  summary: 120,
  body: 20_000,
  sources: 30,
  notices: 5,
  reason: 300,
};
interface DocMark {
  org: string;
  cardId?: string | null;
  working?: string;
  pages?: number;
}
interface Deps extends OrganizerDeps {
  readJson: ReadJson;
  identity(person: Person, people: People): object;
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  assertWritable(me: Viewer, project: string): Promise<void>;
  kbManager(ctx: Scope, me: Person, project: string): Promise<boolean>;
  findSecret(text: string): Promise<unknown>;
  setJson(key: string, value: ByProject<string>): Promise<unknown>;
  /** 有沒有裝「知識庫整理」技能 */
  kbSkillState(project: string, ais: Person[]): Promise<Map<string, string>>;
}

const plainMd = (md: string) =>
  md
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/〔[^〕]*〕/g, "");
const uniqueIds = (value: unknown) => [
  ...new Set(Array.isArray(value) ? value.map(String) : []),
];

const livePages = (project: string) =>
  and(eq(pages.project, project), isNull(pages.deleted_at));
const mentions = (docId: string) => ilike(pages.sources, `%"${docId}"%`);

export function kbPages(deps: Deps) {
  const {
    orm,
    readJson,
    randId,
    nowIso,
    peopleMap,
    identity,
    projectsOf,
    PROJECTS,
    assertWritable,
    kbManager,
    findSecret,
    getJson,
    setJson,
    cardKey,
    kbSkillState,
  } = deps;
  const {
    activeAi,
    canOrganize,
    cardBySeq,
    cardsBySeq,
    kbAiOf,
    queueDocs,
    readableDocs,
    sourceDocs,
    updateCard,
  } = kbOrganizer(deps);

  /** 這支 API 的專案；不是成員就當成沒有 */
  function memberProject(c: Context<ApiEnv>) {
    const project = c.req.param("id") ?? "";
    if (
      !PROJECTS.includes(project) ||
      !projectsOf(c.get("me")).includes(project)
    )
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案的知識庫");
    return project;
  }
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
  async function addEvent(
    project_id: string,
    at: string,
    actor_id: string,
    text: string,
  ) {
    await orm.insert(project_events).values({ project_id, at, actor_id, text });
  }
  // ---------- 文件事件（docs.ts、kb-index.ts 呼叫） ----------
  /** note 不寫時間：網頁用 staleAt 照看的人的時區顯示 */
  async function markStale(project: string, docId: string, note: string) {
    const at = nowIso();
    await orm
      .update(pages)
      .set({ status: "stale", stale_note: note, stale_at: at, updated_at: at })
      .where(and(livePages(project), mentions(docId)));
  }
  const hooks = {
    /** 抽完字（或只有原檔）：leader／管理員放進知識庫的才自動排進整理卡（by＝誰放進知識庫） */
    async afterIndex(docId: string, by?: Person) {
      const [doc] = await orm
        .select()
        .from(docs)
        .where(
          and(eq(docs.id, docId), isNull(docs.deleted_at), eq(docs.in_kb, 1)),
        );
      if (
        !doc ||
        !ORGANIZABLE.includes(doc.kb_status ?? "") ||
        ["todo", "off"].includes(doc.kb_org ?? "") // off＝只抽字不整理
      )
        return;
      const owner = by || (await peopleMap({})).get(doc.uploader_id);
      const aiId = await kbAiOf(doc.project);
      if (!owner || !aiId || !(await kbManager({}, owner, doc.project))) return;
      const [organized] = await orm
        .select({ id: pages.id })
        .from(pages)
        .where(and(livePages(doc.project), mentions(doc.id)))
        .limit(1);
      if (organized) return; // 已整理的不重整
      await queueDocs(
        {},
        owner,
        doc.project,
        [doc],
        aiId,
        `${owner.name} 放進知識庫`,
      );
    },
    /** 同名新文件取代舊的：引用舊文件的知識頁標可能過時 */
    async afterUpload(doc: Doc, me: Person) {
      const replaced = await orm
        .select({ id: docs.id, name: docs.name })
        .from(docs)
        .where(
          and(
            liveDocs(doc.project),
            eq(docs.name, doc.name),
            ne(docs.id, doc.id),
            doc.folder_id
              ? eq(docs.folder_id, doc.folder_id)
              : isNull(docs.folder_id),
          ),
        );
      for (const old of replaced)
        await markStale(
          doc.project,
          old.id,
          `${old.name} 換了新版（${me.name} 上傳）`,
        );
    },
    async afterDelete(doc: Doc, me: Person) {
      await markStale(
        doc.project,
        doc.id,
        `來源文件「${doc.name}」被 ${me.name} 刪除`,
      );
      await orm
        .update(docs)
        .set({ kb_org: null, kb_card: null })
        .where(eq(docs.id, doc.id));
    },
    /** 移出知識庫：引用它的頁標可能過時（文件摘要頁由 leader 決定要不要刪） */
    async afterRemove(doc: Doc, me: Person) {
      await markStale(
        doc.project,
        doc.id,
        `來源已移出知識庫：${doc.name}（${me.name}）`,
      );
    },
    /** 文件清單的整理狀態：todo（在整理卡裡）／off（只搜原文不整理）／done（有知識頁）／stale（引用它的頁可能過時）／none */
    async docMarks(project: string, list: Doc[]) {
      const rows = await orm
        .select({ status: pages.status, sources: pages.sources })
        .from(pages)
        .where(livePages(project));
      const used = new Map<string, { pages: number; stale: boolean }>();
      for (const page of rows)
        for (const { docId } of sourcesOf(page)) {
          const mark = used.get(docId) ?? { pages: 0, stale: false };
          mark.pages++;
          mark.stale ||= page.status === "stale";
          used.set(docId, mark);
        }
      const organizing = await cardsBySeq([
        ...new Set(
          list.flatMap((doc) =>
            doc.kb_org === "todo" && doc.kb_card ? [doc.kb_card] : [],
          ),
        ),
      ]);
      const people: People = organizing.size ? await peopleMap({}) : new Map();
      // 整理卡進行中（AI 接單了）帶 AI 名字；有知識頁帶頁數（知識庫文件清單「整理中 · AI」「已整理 · n 頁」）
      const queued = (card?: Card) =>
        card
          ? {
              cardId: cardKey(card),
              ...(card.status === "進行中"
                ? { working: people.get(card.owner_id ?? "")?.name || "?" }
                : {}),
            }
          : { cardId: null };
      return new Map<string, DocMark>(
        list.map((doc) => {
          if (doc.kb_org === "todo")
            return [
              doc.id,
              { org: "todo", ...queued(organizing.get(doc.kb_card ?? 0)) },
            ];
          const mark = used.get(doc.id);
          return [
            doc.id,
            {
              org:
                doc.kb_org === "off"
                  ? "off"
                  : mark?.stale
                    ? "stale"
                    : mark
                      ? "done"
                      : "none",
              ...(mark ? { pages: mark.pages } : {}),
            },
          ];
        }),
      );
    },
    /** 搜知識頁（kb-index.ts 的 /kb/search 一起用）：標題、一行說明、內文都比對；標題命中加權 */
    async searchPages(project: string, terms: string[]) {
      const rows = await orm
        .select({
          id: pages.id,
          kind: pages.kind,
          title: pages.title,
          summary: pages.summary,
          body: pages.body,
          status: pages.status,
          sources: pages.sources,
        })
        .from(pages)
        .where(
          and(
            livePages(project),
            ...terms.map((term) =>
              or(
                ilike(pages.title, likeArg(term)),
                ilike(pages.summary, likeArg(term)),
                ilike(pages.body, likeArg(term)),
              ),
            ),
          ),
        )
        .limit(200);
      const hits = (text: string, term: string) =>
        text.toLowerCase().split(term.toLowerCase()).length - 1;
      return rows
        .map((page) => ({
          page,
          score: terms.reduce(
            (sum, term) =>
              sum +
              hits(page.body, term) +
              5 * hits(page.title, term) +
              3 * hits(page.summary, term),
            0,
          ),
        }))
        .sort(
          (a, b) =>
            b.score - a.score || a.page.title.localeCompare(b.page.title),
        )
        .map(({ page, score }) => ({
          kind: "page",
          pageId: page.id,
          pageKind: page.kind,
          title: page.title,
          status: page.status,
          sourceCount: sourcesOf(page).length,
          snippet: snippet(`${page.summary}\n${plainMd(page.body)}`, terms),
          score,
        }));
    },
  };

  // ---------- 知識頁 ----------
  function pageView(page: Page, people: People, full = false) {
    const author = people.get(page.author_id);
    return {
      pageId: page.id,
      kind: page.kind,
      title: page.title,
      summary: page.summary,
      status: page.status,
      author: author
        ? identity(author, people)
        : { participantId: page.author_id },
      cardId: page.card_id || null,
      sources: sourcesOf(page).map(({ docId, name }) => ({ docId, name })),
      ...(page.status === "stale"
        ? { staleNote: page.stale_note || "來源已更新", staleAt: page.stale_at }
        : {}),
      createdAt: page.created_at,
      updatedAt: page.updated_at,
      ...(full ? { body: page.body } : {}),
    };
  }
  async function pageOf(c: Context<ApiEnv>, project: string) {
    const [page] = await orm
      .select()
      .from(pages)
      .where(
        and(livePages(project), eq(pages.id, c.req.param("pageId") ?? "")),
      );
    if (!page)
      throw new ApiError(
        404,
        "NOT_FOUND",
        "找不到這個知識頁（可能已刪除，或不在這個專案）",
      );
    return page;
  }
  /** AI 寫頁（新增或修改）：不需核准，寫完直接生效；改寫被退回／過時的頁會恢復成已發布 */
  async function writePage(c: Context<ApiEnv>) {
    const me = c.get("me");
    const project = memberProject(c);
    await assertWritable(me, project);
    if (me.kind !== "ai")
      throw new ApiError(
        403,
        "FORBIDDEN",
        "知識頁由 AI 寫（人類可以退回或刪除）",
      );
    const body = await readJson(c.req.raw);
    const old = c.req.param("pageId") ? await pageOf(c, project) : null;
    /** 沒帶的沿用原本的 */
    function field(name: "title" | "summary" | "body", required = false) {
      const value =
        body[name] === undefined ? old?.[name] : String(body[name]).trim();
      if (required && !value) throw invalid(`${name} 必填`);
      if (value && value.length > LIMITS[name])
        throw invalid(`${name} 上限 ${LIMITS[name]} 字`);
      return value ?? "";
    }
    const kind = body.kind ?? old?.kind;
    if (kind !== "source" && kind !== "topic")
      throw invalid(
        "kind 只能是 source（一份文件的摘要）或 topic（跨文件主題）",
      );
    const title = field("title", true);
    const summary = field("summary");
    const text = field("body", true);
    let sources = old ? sourcesOf(old) : [];
    if (body.sources !== undefined) {
      const ids = uniqueIds(body.sources);
      if (!ids.length || ids.length > LIMITS.sources)
        throw invalid(
          `sources 要 1～${LIMITS.sources} 個 docId（寫這頁讀了哪些文件）`,
        );
      const found = new Map(
        (await readableDocs(project, ids)).map((doc) => [doc.id, doc]),
      );
      const unknown = ids.filter((id) => !found.has(id));
      if (unknown.length)
        throw invalid(
          `找不到這些文件（不在這個專案或已刪除）：${unknown.join("、")}`,
        );
      sources = ids.flatMap((id) => {
        const doc = found.get(id);
        return doc
          ? [{ docId: doc.id, sha256: doc.sha256, name: doc.name }]
          : [];
      });
    }
    if (!sources.length)
      throw invalid("sources 必填：寫這頁讀了哪些文件（docId 陣列）");
    let notices = old ? parseList<string>(old.notices) : [];
    if (body.notices !== undefined) {
      const ids = uniqueIds(body.notices);
      if (ids.length > LIMITS.notices)
        throw invalid(`notices 最多 ${LIMITS.notices} 則`);
      const found = new Map(
        (
          await orm
            .select({ id: messages.id, project: messages.project })
            .from(messages)
            .where(anyOf(messages.id, ids))
        ).map((message) => [message.id, message.project]),
      );
      const wrong = ids.filter((id) => found.get(id) !== project);
      if (wrong.length)
        throw invalid(
          `notices 要是這個專案的訊息 ID（通知專案負責人的那則 [需確認]）：${wrong.join("、")}`,
        );
      notices = ids;
    }
    if (await findSecret(`${title}\n${summary}\n${text}`))
      throw new ApiError(
        400,
        "SECRET_IN_TEXT",
        "知識頁含疑似密鑰（Token、私鑰、密碼），不能存；請拿掉再寫",
      );
    const at = nowIso();
    const content = {
      kind,
      title,
      summary,
      body: text,
      sources: JSON.stringify(sources),
      status: "published",
      author_id: me.id,
      card_id:
        body.cardId === undefined
          ? old?.card_id || null
          : body.cardId
            ? String(body.cardId).slice(0, 20)
            : null,
      notices: JSON.stringify(notices),
      updated_at: at,
    };
    const [saved] = old
      ? await orm
          .update(pages)
          .set({
            ...content,
            stale_note: null,
            stale_at: null,
            update_card: null,
          })
          .where(eq(pages.id, old.id))
          .returning()
      : await orm
          .insert(pages)
          .values({ ...content, id: randId("kbp"), project, created_at: at })
          .returning();
    await orm
      .update(docs)
      .set({ kb_org: null, kb_card: null })
      .where(
        and(
          eq(docs.project, project),
          eq(docs.kb_org, "todo"),
          anyOf(
            docs.id,
            sources.map((source) => source.docId),
          ),
        ),
      );
    return c.json(
      pageView(saved, await peopleMap(c.get("ctx"))),
      old ? 200 : 201,
    );
  }
  const KB = "/api/projects/:id/kb";
  const routes = new Hono<ApiEnv>()
    .get(`${KB}/settings`, async (c) => {
      const project = memberProject(c);
      const ctx = c.get("ctx");
      const people = await peopleMap(ctx);
      const aiId = await kbAiOf(project);
      const working = await orm
        .select({ owner: cards.owner_id, n: count() })
        .from(cards)
        .where(and(eq(cards.project, project), eq(cards.status, "進行中")))
        .groupBy(cards.owner_id);
      const busy = new Map(working.map((row) => [row.owner, row.n]));
      const candidates = [...people.values()].filter((person) =>
        canOrganize(person, project),
      );
      const skill = await kbSkillState(project, candidates); // 沒裝「知識庫整理」技能的要提醒
      return c.json({
        project,
        aiId: (await activeAi(ctx, project, aiId)) ? aiId : null,
        canManage: await kbManager(ctx, c.get("me"), project),
        candidates: candidates.map((ai) => ({
          participantId: ai.id,
          name: ai.name,
          role: ai.role || "",
          builtinRoleEn: ROLES.find(
            (role) => role.key === ai.role_key && role.role === ai.role,
          )?.en?.role,
          shortCode: ai.code || "",
          standby: !!ai.standby_at && Date.now() - ai.standby_at < 10 * 60_000,
          working: busy.get(ai.id) || 0,
          kbSkill: skill.get(ai.id) || "none",
        })),
      });
    })
    .put(`${KB}/settings`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = memberProject(c);
      await assertWritable(me, project);
      await managerOnly(c, project, "設定知識庫整理 AI");
      const body = await readJson(c.req.raw);
      const aiId =
        body.aiId === null || body.aiId === "" ? null : String(body.aiId || "");
      const ai = await activeAi(ctx, project, aiId);
      if (aiId && !ai)
        throw invalid(
          "aiId 要是這個專案裡、不是唯讀的 AI 成員；不自動整理請傳 null",
        );
      const all = (await getJson("kb_ai")) || {};
      if (aiId) all[project] = aiId;
      else delete all[project];
      await setJson("kb_ai", all);
      await addEvent(
        project,
        nowIso(),
        me.id,
        `${me.name} 把知識庫整理 AI 設為${ai ? `「${ai.name}」` : "「不自動整理」"}`,
      );
      return c.json({ project, aiId });
    })
    // 手動「請 AI 整理」（leader／管理員）：勾選的文件，已整理過的也重整；含密鑰、抽字失敗、還沒抽完的跳過
    .post(`${KB}/organize`, async (c) => {
      const me = c.get("me");
      const project = memberProject(c);
      await assertWritable(me, project);
      await managerOnly(c, project, "請 AI 整理");
      const body = await readJson(c.req.raw);
      const ids = uniqueIds(body.docIds);
      if (!ids.length || ids.length > 50)
        throw invalid("docIds 要 1～50 份文件");
      const chosen = (await readableDocs(project, ids)).filter(
        (doc) =>
          doc.in_kb && // 不在知識庫的不整理
          ORGANIZABLE.includes(doc.kb_status ?? "") &&
          !(doc.kb_org === "todo" && doc.kb_card),
      );
      if (!chosen.length)
        throw new ApiError(
          400,
          "KB_NOTHING",
          "選的文件都不能整理（不在知識庫、含疑似密鑰、抽字失敗或中、已經在整理卡裡）",
        );
      const result = await queueDocs(
        c.get("ctx"),
        me,
        project,
        chosen,
        body.aiId ? String(body.aiId) : await kbAiOf(project),
        `${me.name} 勾選 ${chosen.length} 份`,
      );
      return c.json({
        ...result,
        skipped: ids.filter((id) => !chosen.some((doc) => doc.id === id)),
      });
    })
    // 總目錄：主題頁在前、文件摘要頁在後；todo＝排在整理卡裡、還沒寫頁的文件（整理 AI 照這個做）
    .get(`${KB}/pages`, async (c) => {
      const project = memberProject(c);
      const ctx = c.get("ctx");
      const people = await peopleMap(ctx);
      const all = await orm
        .select()
        .from(pages)
        .where(livePages(project))
        .orderBy(asc(pages.title));
      const todo = await orm
        .select({
          id: docs.id,
          name: docs.name,
          kb_status: docs.kb_status,
          kb_card: docs.kb_card,
        })
        .from(docs)
        .where(and(liveDocs(project), eq(docs.kb_org, "todo")))
        .orderBy(asc(docs.created_at));
      const organizing = await cardsBySeq([
        ...new Set(todo.flatMap((doc) => doc.kb_card ?? [])),
      ]);
      const isTopic = (page: Page) => page.kind === "topic";
      return c.json({
        project,
        items: [
          ...all.filter(isTopic),
          ...all.filter((page) => !isTopic(page)),
        ].map((page) => pageView(page, people)),
        canManage: await kbManager(ctx, c.get("me"), project),
        todo: todo.map((doc) => {
          const card = organizing.get(doc.kb_card ?? 0);
          return {
            docId: doc.id,
            name: doc.name,
            onlyOriginal: ["original", "pdf_package_missing"].includes(
              doc.kb_status ?? "",
            ),
            cardId: (card && cardKey(card)) || null,
          };
        }),
      });
    })
    .get(`${KB}/pages/:pageId`, async (c) => {
      const project = memberProject(c);
      const ctx = c.get("ctx");
      const people = await peopleMap(ctx);
      const page = await pageOf(c, project);
      const ids = parseList<string>(page.notices);
      const sent = ids.length
        ? await orm
            .select({ id: messages.id, created_at: messages.created_at })
            .from(messages)
            .where(anyOf(messages.id, ids))
        : [];
      const receivers = ids.length
        ? await orm
            .select({
              message_id: recipients.message_id,
              participant_id: recipients.participant_id,
            })
            .from(recipients)
            .where(anyOf(recipients.message_id, ids))
        : [];
      const found = new Map((await sourceDocs(page)).map((d) => [d.id, d]));
      const updating = await cardBySeq(page.update_card);
      return c.json({
        ...pageView(page, people, true),
        canManage: await kbManager(ctx, c.get("me"), project),
        sources: sourcesOf(page).map(({ docId, name }) => {
          const doc = found.get(docId);
          return {
            docId,
            name: doc?.name || name,
            exists: !!doc,
            inKb: !!doc?.in_kb,
          };
        }),
        notices: ids.flatMap((id) => {
          const message = sent.find((row) => row.id === id);
          return message
            ? {
                messageId: id,
                at: message.created_at,
                to: receivers
                  .filter((row) => row.message_id === id)
                  .flatMap((row) => people.get(row.participant_id)?.name || []),
              }
            : [];
        }),
        ...(updating && !CLOSED.includes(updating.status)
          ? { updateCard: cardKey(updating) }
          : {}),
      });
    })
    .post(`${KB}/pages`, writePage)
    .patch(`${KB}/pages/:pageId`, writePage)
    .post(`${KB}/pages/:pageId/return`, async (c) => {
      const me = c.get("me");
      const project = memberProject(c);
      await assertWritable(me, project);
      await managerOnly(c, project, "退回知識頁");
      const page = await pageOf(c, project);
      const body = await readJson(c.req.raw);
      const reason = String(body.reason || "").trim();
      if (!reason || reason.length > LIMITS.reason)
        throw invalid(
          `reason 必填，1～${LIMITS.reason} 字：哪裡要改（會寫進更新卡給 AI 看）`,
        );
      const at = nowIso();
      const note = `${me.name} 退回：${reason}`;
      await orm
        .update(pages)
        .set({
          status: "stale",
          stale_note: note,
          stale_at: at,
          updated_at: at,
        })
        .where(eq(pages.id, page.id));
      // 退回給原本寫的 AI
      const result = await updateCard(
        c.get("ctx"),
        me,
        page,
        page.author_id,
        "被退回",
        note,
      );
      await addEvent(
        project,
        at,
        me.id,
        `${me.name} 退回知識頁「${page.title}」：${reason}`.slice(0, 500),
      );
      return c.json({ ok: true, pageId: page.id, status: "stale", ...result });
    })
    .post(`${KB}/pages/:pageId/refresh`, async (c) => {
      const project = memberProject(c);
      await assertWritable(c.get("me"), project);
      await managerOnly(c, project, "請 AI 更新知識頁");
      const page = await pageOf(c, project);
      if (page.status !== "stale")
        throw new ApiError(409, "KB_NOT_STALE", "這頁沒有過時，不用更新");
      const found = await sourceDocs(page);
      if (found.length && !found.some((doc) => doc.in_kb))
        throw new ApiError(
          409,
          "KB_SOURCE_OUT",
          "這頁的來源都已移出知識庫，不會再更新；不要了請刪除這頁",
        );
      const result = await updateCard(
        c.get("ctx"),
        c.get("me"),
        page,
        (await kbAiOf(project)) || page.author_id,
        "來源已更新",
        page.stale_note || "來源已更新，請重讀來源文件後改寫",
      );
      return c.json({ ok: true, pageId: page.id, ...result });
    })
    .delete(`${KB}/pages/:pageId`, async (c) => {
      const me = c.get("me");
      const project = memberProject(c);
      await assertWritable(me, project);
      await managerOnly(c, project, "刪除知識頁");
      const page = await pageOf(c, project);
      const at = nowIso();
      await orm
        .update(pages)
        .set({ deleted_at: at, deleted_by: me.id })
        .where(eq(pages.id, page.id));
      await addEvent(
        project,
        at,
        me.id,
        `${me.name} 刪除知識頁「${page.title}」`,
      );
      return c.json({ ok: true, pageId: page.id });
    });

  return { routes, hooks };
}
