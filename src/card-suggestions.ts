// AI 建議：AI 只能建議改別人的卡片、替別人建卡，由人類採用或略過
import { and, count, desc, eq, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "./api.ts";
import { anyOf, type Orm } from "./db/client.ts";
import {
  card_log,
  card_msgs,
  cards,
  messages,
  suggestions,
} from "./db/schema.ts";

const MAX_PENDING = 20; // 每隻 AI 最多幾則還沒處理
const MAX_BATCH = 50;
const DECISION = "決策";
const NOTE = "人類紀錄";
/** 採用時可以先改的文字欄位 */
const TEXTS = ["title", "reason", "next", "blocker", "criteria"] as const;

type Card = typeof cards.$inferSelect;
type Suggestion = typeof suggestions.$inferSelect;
/** project：卡片的專案；建議建卡的還沒有卡，用內容裡的 */
type Found = Suggestion & { project: string | null };
type Fields = Record<(typeof TEXTS)[number], string>;
/** kind＝create 的內容 */
interface NewCard extends Fields {
  type: string;
  project: string;
  ownerId: string | null;
  waitForId: string | null;
}
/** kind＝status 的內容 */
interface StatusChange {
  to: string;
  waitForId: string | null;
}
type Payload = Partial<NewCard & StatusChange>;
/** 批次採用時先收集，最後每位收件人合併成一則 */
interface Notice {
  card: Card;
  ids: (string | null | undefined)[];
}

/** cards.js 的卡片共用函式，那一塊搬到 TypeScript 時一起整理 */
interface CardTools {
  keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
  view(card: Card, people: People): object;
  personRef(people: People, id: string | null | undefined): object | null;
  /** 用卡號找；看不到的當成找不到 */
  load(id: string, me: Person): Promise<Card>;
  /** 讀一個文字欄位並檢查長度；沒帶是 undefined */
  readText(
    body: Record<string, unknown>,
    field: string,
    options?: { required?: boolean },
  ): string | undefined;
  readType(value: unknown): string;
  readStatus(value: unknown): string;
  /** 有效的成員 id；沒填是 null */
  readPerson(
    people: People,
    id: unknown,
    label: string,
  ): Promise<string | null>;
  canEdit(me: Person, card: Card): boolean;
  /** 流程管狀態的卡不能手動改 */
  assertManualStatus(card: Card, to: string): Promise<void>;
  statusChange(
    card: Card,
    to: string,
    me: Person,
    at: string,
  ): { sets: Partial<Card>; logs: string[] };
  /** 版本相符才存，並寫紀錄 */
  save(
    card: Card,
    sets: Partial<Card>,
    logs: string[],
    me: Person,
    at: string,
  ): Promise<void>;
  /** 新增卡片、給專案卡號、套流程。silent：流程自己會通知 */
  addCard(
    row: Partial<Card>,
    me: Person,
  ): Promise<{ card: Card; silent: boolean }>;
  notify(
    ctx: RequestScope,
    me: Person,
    card: Card,
    ids: Notice["ids"],
    summary: string,
    key: string,
  ): Promise<void>;
  /** 結案或重開之後的連動：通知等它的卡、子卡 */
  afterStatus(
    ctx: RequestScope,
    me: Person,
    card: Card,
    before: string,
    after: string,
  ): Promise<unknown>;
  noteReadOnly(): ApiError;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、指派給唯讀的人：卡片的寫入都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  randId(prefix: string): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** joined：實際加入的專案，不含只是管得到的 */
  projectsOf: {
    (person: Person): string[];
    joined(person: Person): string[];
  };
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  isolatedFrom(me: Person): boolean;
  parseLimit(url: URL, standard: number, max: number): number;
  invalidatePeople(): void;
  createMessage(
    ctx: RequestScope,
    me: Person,
    message: {
      text: string;
      requestId: string;
      recipientIds: string[];
      project?: string;
    },
  ): Promise<unknown>;
  tools: CardTools;
}

const payloadOf = (suggestion: Suggestion): Payload =>
  JSON.parse(suggestion.payload || "{}");
const notFound = () => new ApiError(404, "NOT_FOUND", "找不到這則建議");
const alreadyDone = () =>
  new ApiError(409, "NOT_PENDING", "這則建議已經被處理過了。");
function humanOnly(me: Person) {
  if (me.kind !== "human")
    throw new ApiError(403, "FORBIDDEN", "只有人類成員能採用或略過建議。");
}
/** 卡片在建議之後有任何存檔就算過期，只能略過 */
const isStale = (suggestion: Suggestion, card: Pick<Card, "updated_at">) =>
  card.updated_at > suggestion.created_at;

export function cardSuggestions({
  orm,
  readJson,
  guard,
  nowIso,
  randId,
  peopleMap,
  projectsOf,
  PROJECTS,
  isolatedFrom,
  parseLimit,
  invalidatePeople,
  createMessage,
  tools,
}: Deps) {
  const project = sql<
    string | null
  >`coalesce(${cards.project}, ${suggestions.payload}::json ->> 'project')`;
  const find = (...conditions: Parameters<typeof and>) =>
    orm
      .select({ suggestion: suggestions, project })
      .from(suggestions)
      .leftJoin(cards, eq(cards.seq, suggestions.card_seq))
      .where(and(...conditions));
  async function findOne(...conditions: Parameters<typeof and>) {
    const [row] = await find(...conditions);
    return row ? { ...row.suggestion, project: row.project } : null;
  }
  /** 看不到那個專案的當成找不到 */
  async function load(id: string, me: Person): Promise<Found> {
    const number = /^S-(\d+)$/.exec(id);
    const found =
      number && (await findOne(eq(suggestions.id, Number(number[1]))));
    if (
      !found ||
      (isolatedFrom(me) && !projectsOf(me).includes(found.project ?? ""))
    )
      throw notFound();
    return found;
  }
  async function cardBySeq(seq: number | null) {
    const [card] =
      seq === null
        ? []
        : await orm.select().from(cards).where(eq(cards.seq, seq));
    return card ?? null;
  }

  async function views(list: Suggestion[], people: People) {
    const seqs = list.flatMap(({ card_seq, result_card_seq }) =>
      [card_seq, result_card_seq].filter((seq) => seq !== null),
    );
    const found = new Map(
      (seqs.length
        ? await orm
            .select()
            .from(cards)
            .where(anyOf(cards.seq, [...new Set(seqs)]))
        : []
      ).map((card) => [card.seq, card]),
    );
    const person = (id: string | null | undefined) =>
      tools.personRef(people, id);
    return list.map((suggestion) => {
      const payload = payloadOf(suggestion);
      const { kind, state, result_card_seq: resultSeq } = suggestion;
      const card = found.get(suggestion.card_seq ?? 0);
      const result = found.get(resultSeq ?? 0);
      return {
        project: card?.project ?? payload.project ?? null,
        suggestionId: `S-${suggestion.id}`,
        kind,
        state,
        expired: state === "pending" && !!card && isStale(suggestion, card),
        from: person(suggestion.from_id),
        why: suggestion.why,
        basisMessageId: suggestion.basis_message_id,
        createdAt: suggestion.created_at,
        card: card
          ? {
              cardId: tools.keyOf(card),
              title: card.title,
              status: card.status,
            }
          : null,
        to: payload.to ?? null,
        waitFor: person(payload.waitForId),
        create:
          kind === "create"
            ? {
                type: payload.type,
                title: payload.title,
                reason: payload.reason,
                owner: person(payload.ownerId),
                next: payload.next,
                blocker: payload.blocker,
                waitFor: person(payload.waitForId),
                criteria: payload.criteria,
              }
            : null,
        resolvedBy: person(suggestion.resolved_by),
        resolvedAt: suggestion.resolved_at,
        resultCardId: result
          ? tools.keyOf(result)
          : resultSeq
            ? `C-${resultSeq + 100}` // 卡不在了，只剩舊的全站編號
            : null,
      };
    });
  }
  async function view(suggestion: Suggestion, people: People) {
    const [shown] = await views([suggestion], people);
    return shown;
  }

  // ---------- 提建議 ----------
  async function readNewCard(
    me: Person,
    people: People,
    body: Record<string, unknown>,
  ): Promise<NewCard> {
    const title = tools.readText(body, "title", { required: true });
    if (title === undefined) throw invalid("title 為必填");
    const type = tools.readType(body.type ?? "工作");
    if (type === DECISION)
      throw invalid(
        "決策卡片請直接用 POST /api/cards 建立（它本來就是等人類決定）。",
      );
    if (type === NOTE)
      throw new ApiError(403, "HUMAN_ONLY", "人類紀錄只有人類能建立。");
    const ownerId = await tools.readPerson(people, body.ownerId, "負責人");
    if (!ownerId || ownerId === me.id)
      throw new ApiError(
        400,
        "USE_POST",
        "替自己建卡或不指派負責人，請直接用 POST /api/cards；建議只用在「把工作指派給別人」。",
      );
    const joined = projectsOf.joined(me);
    const wanted =
      body.project ?? (joined.length === 1 ? joined[0] : undefined);
    const into = PROJECTS.find((id) => id === wanted);
    if (!into) throw invalid(`project 為必填：${projectsOf(me).join("、")}`);
    return {
      type,
      project: into,
      title,
      reason: tools.readText(body, "reason") ?? "",
      ownerId,
      next: tools.readText(body, "next") ?? "",
      blocker: tools.readText(body, "blocker") ?? "",
      waitForId: await tools.readPerson(people, body.waitForId, "等誰"),
      criteria: tools.readText(body, "criteria") ?? "",
    };
  }
  async function readStatusChange(
    me: Person,
    people: People,
    body: Record<string, unknown>,
  ): Promise<{ card: Card; payload: StatusChange }> {
    const card = await tools.load(String(body.cardId ?? ""), me);
    if (card.type === NOTE) throw tools.noteReadOnly();
    const to = tools.readStatus(body.status);
    if (tools.canEdit(me, card))
      throw new ApiError(
        400,
        "USE_PATCH",
        "這張是你負責的卡片，請直接用 PATCH /api/cards/:id 修改。",
      );
    if (card.status === to)
      throw new ApiError(400, "NO_CHANGE", `這張卡片已經是「${to}」了。`);
    await tools.assertManualStatus(card, to);
    if (card.type === DECISION && to === "已完成")
      throw new ApiError(
        400,
        "USE_DECIDE",
        "決策卡片要由決策者決定，不能建議直接完成。",
      );
    const waitForId = await tools.readPerson(people, body.waitForId, "等誰");
    return { card, payload: { to, waitForId } };
  }

  // ---------- 採用 ----------
  async function resolve(
    { id }: Suggestion,
    me: Person,
    state: "applied" | "skipped",
    resultSeq: number | null = null,
  ) {
    const [resolved] = await orm
      .update(suggestions)
      .set({
        state,
        resolved_by: me.id,
        resolved_at: nowIso(),
        result_card_seq: resultSeq,
      })
      .where(and(eq(suggestions.id, id), eq(suggestions.state, "pending")))
      .returning();
    if (!resolved) throw alreadyDone();
    return resolved;
  }
  /** collect：批次時通知先收集起來；單筆採用當場發 */
  async function apply(
    ctx: RequestScope,
    me: Person,
    suggestion: Suggestion,
    body: Record<string, unknown>,
    collect?: Notice[],
  ) {
    if (suggestion.state !== "pending") throw alreadyDone();
    const people = await peopleMap(ctx);
    const from = people.get(suggestion.from_id)?.name || "AI";
    async function tell(card: Card, ids: Notice["ids"], summary: string) {
      if (collect) collect.push({ card, ids });
      else
        await tools.notify(ctx, me, card, ids, summary, `sug${suggestion.id}`);
    }
    return suggestion.kind === "status"
      ? applyStatus(ctx, me, suggestion, people, from, tell)
      : applyCreate(me, suggestion, body, people, from, tell);
  }
  type Tell = (
    card: Card,
    ids: Notice["ids"],
    summary: string,
  ) => Promise<void>;
  async function applyStatus(
    ctx: RequestScope,
    me: Person,
    suggestion: Suggestion,
    people: People,
    from: string,
    tell: Tell,
  ) {
    const { to = "", waitForId } = payloadOf(suggestion);
    const card = await cardBySeq(suggestion.card_seq);
    if (!card) throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
    if (isStale(suggestion, card))
      throw new ApiError(
        409,
        "EXPIRED",
        "這張卡在建議之後已有變動，建議已過期，只能略過。",
      );
    if (card.status === to) {
      await resolve(suggestion, me, "applied", card.seq);
      return { created: false, card: tools.view(card, people) };
    }
    await tools.assertManualStatus(card, to);
    const at = nowIso();
    const { sets, logs } = tools.statusChange(card, to, me, at);
    const [first, ...rest] = logs;
    const lines = [`採用 ${from} 的建議：${first}`, ...rest];
    if (waitForId && waitForId !== card.wait_for_id) {
      sets.wait_for_id = waitForId;
      lines.push(`等誰改為 ${people.get(waitForId)?.name}`);
    }
    await tools.save(card, sets, lines, me, at);
    await resolve(suggestion, me, "applied", card.seq);
    invalidatePeople();
    await tell(
      card,
      [suggestion.from_id, waitForId],
      `採用了 ${from} 的建議：狀態改為 ${to}`,
    );
    await tools.afterStatus(ctx, me, card, card.status, to);
    const saved = await cardBySeq(card.seq);
    return { created: false, card: tools.view(saved ?? card, people) };
  }
  /** 採用時可以先改欄位 */
  async function applyCreate(
    me: Person,
    suggestion: Suggestion,
    body: Record<string, unknown>,
    people: People,
    from: string,
    tell: Tell,
  ) {
    const fields = payloadOf(suggestion);
    for (const name of TEXTS)
      fields[name] =
        tools.readText(body, name, { required: name === "title" }) ??
        fields[name];
    if (body.type !== undefined) {
      fields.type = tools.readType(body.type);
      if (fields.type === DECISION) throw invalid("決策卡片請直接建立");
    }
    if (body.project !== undefined) {
      fields.project = PROJECTS.find((id) => id === body.project);
      if (!fields.project)
        throw invalid(`project 需為：${projectsOf(me).join("、")}`);
    }
    if (body.ownerId !== undefined)
      fields.ownerId = await tools.readPerson(people, body.ownerId, "負責人");
    if (body.waitForId !== undefined)
      fields.waitForId = await tools.readPerson(people, body.waitForId, "等誰");
    const { type, ownerId = null, waitForId = null } = fields;
    const at = nowIso();
    const { card, silent } = await tools.addCard(
      {
        uid: randId("card"),
        type,
        title: fields.title,
        reason: fields.reason ?? "",
        owner_id: ownerId,
        status: type === "阻塞" ? "受阻" : "待處理",
        next: fields.next ?? "",
        blocker: fields.blocker ?? "",
        wait_for_id: waitForId,
        criteria: fields.criteria ?? "",
        created_by: suggestion.from_id,
        request_id: `sug_${suggestion.id}`,
        created_at: at,
        updated_at: at,
        project: fields.project || PROJECTS[0],
      },
      me,
    );
    await orm.insert(card_log).values({
      card_seq: card.seq,
      at,
      by_id: me.id,
      via: "網頁",
      text: `採用 ${from} 的建議建立卡片（類型：${type}）`,
    });
    if (suggestion.basis_message_id)
      await orm
        .insert(card_msgs)
        .values({
          card_seq: card.seq,
          message_id: suggestion.basis_message_id,
        })
        .onConflictDoNothing();
    await resolve(suggestion, me, "applied", card.seq);
    invalidatePeople();
    const owner = ownerId ? `，負責人 ${people.get(ownerId)?.name}` : "";
    if (!silent)
      await tell(
        card,
        [suggestion.from_id, ownerId, waitForId],
        `採用了 ${from} 的建議建立這張卡${owner}`,
      );
    return { created: true, card: tools.view(card, people) };
  }
  /** 批次的通知：每位收件人（提案 AI、新負責人、等待對象）只發一則，列出與他有關的卡 */
  async function tellTogether(
    ctx: RequestScope,
    me: Person,
    notices: Notice[],
    sample: string,
  ) {
    const byPerson = new Map<string, Map<string, string>>();
    for (const { card, ids } of notices)
      for (const id of new Set(ids)) {
        if (!id || id === me.id) continue;
        const theirs = byPerson.get(id) ?? new Map<string, string>();
        byPerson.set(id, theirs.set(tools.keyOf(card), card.project ?? ""));
      }
    for (const [id, theirs] of byPerson) {
      const keys = [...theirs.keys()];
      const projects = [...new Set(theirs.values())];
      try {
        await createMessage(ctx, me, {
          text: `[通知] 批次採用了 AI 建議，與你有關的 ${keys.length} 張卡：${keys.join("、")}`.slice(
            0,
            1900,
          ),
          requestId:
            `sugbatch_${id}_${sample}_${keys.length}_${Date.now()}`.slice(
              0,
              128,
            ),
          recipientIds: [id],
          project: projects.length === 1 ? projects[0] : undefined,
        });
      } catch (error) {
        console.error(
          "batch notify failed:",
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  /** 收件匣也用。AI 只看自己提的；人類只看實際加入的專案 */
  async function list(
    ctx: RequestScope,
    me: Person,
    { state = "pending", limit = 200 } = {},
  ) {
    const joined = projectsOf.joined(me);
    const seesAll = !isolatedFrom(me) && joined.length >= projectsOf(me).length;
    const rows = await find(
      eq(suggestions.state, state),
      me.kind !== "human"
        ? eq(suggestions.from_id, me.id)
        : seesAll
          ? undefined
          : sql`${project} = any(${sql.param(joined)})`,
    )
      .orderBy(desc(suggestions.id))
      .limit(limit);
    return views(
      rows.map(({ suggestion }) => suggestion),
      await peopleMap(ctx),
    );
  }

  const SUGGESTIONS = "/api/suggestions";
  const routes = new Hono<ApiEnv>()
    .post(SUGGESTIONS, async (c) => {
      await guard(c);
      const me = c.get("me");
      if (me.kind !== "ai")
        throw invalid("建議是給 AI 用的：人類請直接建立或修改卡片。");
      const body = await readJson(c.req.raw);
      const requestId =
        typeof body.requestId === "string" ? body.requestId.trim() : "";
      if (!requestId || requestId.length > 128)
        throw invalid("requestId 為必填，長度 1～128");
      const people = await peopleMap(c.get("ctx"));
      const mine = eq(suggestions.from_id, me.id);
      const isPending = eq(suggestions.state, "pending");
      const again = async (suggestion: Suggestion) =>
        c.json({ ...(await view(suggestion, people)), duplicate: true });
      const sent = await findOne(mine, eq(suggestions.request_id, requestId));
      if (sent) return again(sent);
      const why = String(body.why ?? "").trim();
      if (!why) throw invalid("why 為必填：請說明為什麼建議這樣改");
      if (why.length > 300) throw invalid("why 上限 300 字");
      const basis = body.basisMessageId ? String(body.basisMessageId) : null;
      if (basis) {
        const [message] = await orm
          .select({ id: messages.id })
          .from(messages)
          .where(eq(messages.id, basis));
        if (!message) throw invalid("找不到 basisMessageId 這則訊息");
      }
      const [{ n: pending }] = await orm
        .select({ n: count() })
        .from(suggestions)
        .where(and(mine, isPending));
      if (pending >= MAX_PENDING)
        throw new ApiError(
          429,
          "TOO_MANY_SUGGESTIONS",
          `你還有 ${pending} 則建議沒被處理，請先等人類處理再提新的。`,
        );
      const { kind } = body;
      if (kind !== "create" && kind !== "status")
        throw invalid("kind 需為 'create' 或 'status'");
      const about =
        kind === "create"
          ? { card: null, payload: await readNewCard(me, people, body) }
          : await readStatusChange(me, people, body);
      const payload = JSON.stringify(about.payload);
      if (about.card) {
        const same = await findOne(
          mine,
          isPending,
          eq(suggestions.kind, kind),
          eq(suggestions.card_seq, about.card.seq),
          eq(suggestions.payload, payload),
        );
        if (same) return again(same);
      }
      const [saved] = await orm
        .insert(suggestions)
        .values({
          kind,
          from_id: me.id,
          card_seq: about.card?.seq ?? null,
          payload,
          basis_message_id: basis,
          why,
          request_id: requestId,
          created_at: nowIso(),
        })
        .returning();
      return c.json(await view(saved, people), 201);
    })
    .get(SUGGESTIONS, async (c) => {
      const url = new URL(c.req.url);
      const state = url.searchParams.get("state") || "pending";
      if (!["pending", "applied", "skipped"].includes(state))
        throw invalid("state 需為 pending、applied 或 skipped");
      const limit = parseLimit(url, 100, 200);
      return c.json({
        items: await list(c.get("ctx"), c.get("me"), { state, limit }),
      });
    })
    // 只接受明確列出的建議，不做「全部採用」；逐筆沿用單筆邏輯，部分失敗不中斷
    .post(`${SUGGESTIONS}/batch`, async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      humanOnly(me);
      const { action, ids: raw } = await readJson(c.req.raw);
      if (action !== "apply" && action !== "skip")
        throw invalid("action 需為 'apply' 或 'skip'");
      const ids = [...new Set(Array.isArray(raw) ? raw.map(String) : [])];
      if (!ids.length)
        throw invalid('ids 為必填：要處理的建議編號（例如 ["S-1","S-2"]）');
      if (ids.length > MAX_BATCH) throw invalid("一次最多 50 則");
      const notices: Notice[] = [];
      const results: {
        id: string;
        ok: boolean;
        error?: string;
        message?: string;
      }[] = [];
      for (const id of ids)
        try {
          const suggestion = await load(id, me);
          if (action === "skip") await resolve(suggestion, me, "skipped");
          else await apply(ctx, me, suggestion, {}, notices);
          results.push({ id, ok: true });
        } catch (error) {
          results.push({
            id,
            ok: false,
            error: error instanceof ApiError ? error.code : "ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      await tellTogether(ctx, me, notices, ids.slice(0, 3).join(""));
      const done = results.filter(({ ok }) => ok).length;
      return c.json({ action, results, done, failed: results.length - done });
    })
    .post(`${SUGGESTIONS}/:id/apply`, async (c) => {
      await guard(c);
      const me = c.get("me");
      humanOnly(me);
      const body = await readJson(c.req.raw);
      const { created, card } = await apply(
        c.get("ctx"),
        me,
        await load(c.req.param("id"), me),
        body,
      );
      return c.json(card, created ? 201 : 200);
    })
    .post(`${SUGGESTIONS}/:id/skip`, async (c) => {
      await guard(c);
      const me = c.get("me");
      humanOnly(me);
      const skipped = await resolve(
        await load(c.req.param("id"), me),
        me,
        "skipped",
      );
      return c.json(await view(skipped, await peopleMap(c.get("ctx"))));
    });

  return { routes, list };
}
