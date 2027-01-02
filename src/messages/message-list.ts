// 讀訊息：清單（游標、最近幾小時、時間範圍）、單則、前後文，和等回覆的訊息後來怎麼了
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  max,
  or,
  type SQL,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  onlyParams,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { decodeCursor, encodeCursor } from "../cursor.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { decision_resolutions, messages } from "../db/schema.ts";
import type { MessageAccess } from "../access/message-access.ts";
import { closesAsk, headline, stateOf } from "./message-rules.ts";
import type { Message, MessageView, messageViews } from "./message-view.ts";

const HOUR_MS = 3600_000;
const MAX_WIDE = 300; // 依時間讀的一次最多幾則
const BRIEF_CHARS = 80;
const MAX_CLOSED = 40;

interface Deps {
  orm: Orm;
  parseLimit(url: URL, standard?: number, max?: number): number;
  /** ?project= 指的專案；null＝不用限制 */
  projectsIn(project: string | null, me: Person): string[] | null;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 這個人能不能刪除、復原這則 */
  permissionsFor(
    ctx: RequestScope,
    me: Viewer,
    message: Message,
  ): Promise<object>;
  access: Pick<MessageAccess, "scope" | "canSee">;
  view: ReturnType<typeof messageViews>;
}

const { seq, created_at: createdAt } = messages;
const notFound = () => new ApiError(404, "NOT_FOUND", "找不到訊息");
const isoOf = (time: number) => new Date(time).toISOString();
function readTime(query: URLSearchParams, name: string) {
  const raw = query.get(name);
  if (raw === null) return null;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) throw invalid(`${name} 需為有效的時間（ISO 格式）`);
  return isoOf(time);
}

export function messageReader({
  orm,
  parseLimit,
  projectsIn,
  peopleMap,
  permissionsFor,
  access,
  view,
}: Deps) {
  /** 看得到的訊息；?project= 時只要那個專案，和發給全部專案的 */
  async function visible(me: Person, project: string | null) {
    const wanted = projectsIn(project, me);
    return and(
      wanted
        ? or(
            isNull(messages.project),
            wanted.length ? inArray(messages.project, wanted) : undefined,
          )
        : undefined,
      await access.scope(me),
    );
  }
  async function latestSeq() {
    const [{ value }] = await orm.select({ value: max(seq) }).from(messages);
    return value ?? 0;
  }
  /** 最新的 limit 則，由舊到新排 */
  const readNewest = async (
    limit: number,
    ...conditions: (SQL | undefined)[]
  ) =>
    (
      await orm
        .select()
        .from(messages)
        .where(and(...conditions))
        .orderBy(desc(seq))
        .limit(limit)
    ).reverse();
  const readOldest = (limit: number, ...conditions: (SQL | undefined)[]) =>
    orm
      .select()
      .from(messages)
      .where(and(...conditions))
      .orderBy(asc(seq))
      .limit(limit);
  const hasAny = async (...conditions: (SQL | undefined)[]) =>
    (await readNewest(1, ...conditions)).length > 0;
  async function find(me: Person, id: string) {
    const [message] = await orm
      .select()
      .from(messages)
      .where(eq(messages.id, id));
    if (!message || !(await access.canSee(me, message))) throw notFound();
    return message;
  }

  // ---------- 清單 ----------
  /** 往前讀的起點：beforeId 或 before 之前；都沒帶就從最新的開始 */
  async function readUpper(query: URLSearchParams, latest: number) {
    const id = query.get("beforeId");
    const cursor = query.get("before");
    if (!id) return cursor ? decodeCursor(cursor) : latest + 1;
    const [message] = await orm
      .select({ seq })
      .from(messages)
      .where(eq(messages.id, id));
    if (!message) throw new ApiError(404, "NOT_FOUND", "beforeId 不存在");
    return message.seq;
  }
  /** since（含）到 until（不含） */
  async function listRange(
    ctx: RequestScope,
    url: URL,
    where: SQL | undefined,
  ) {
    const query = url.searchParams;
    const since = readTime(query, "since");
    const until = readTime(query, "until");
    if (since && until && since >= until) throw invalid("since 要早於 until");
    const latest = await latestSeq();
    const upper = await readUpper(query, latest);
    const limit = parseLimit(url, 200, MAX_WIDE);
    const inRange = and(
      since ? gte(createdAt, since) : undefined,
      until ? lt(createdAt, until) : undefined,
      where,
    );
    const rows = await readNewest(limit, lt(seq, upper), inRange);
    const oldest = rows[0]?.seq ?? upper;
    const hasMore =
      rows.length >= limit && (await hasAny(lt(seq, oldest), inRange));
    return {
      items: await view.views(ctx, rows),
      nextCursor: encodeCursor(latest),
      olderCursor: hasMore ? encodeCursor(oldest) : null,
      hasMore,
      from: rows[0]?.created_at ?? null,
    };
  }
  /** 最近 span 小時，不到 min 則就補到 min 則；往前翻時從更早那段最新的一則算起，中間沒訊息的時間直接跳過 */
  async function listSpan(
    ctx: RequestScope,
    url: URL,
    where: SQL | undefined,
    span: number,
  ) {
    const query = url.searchParams;
    const limit = parseLimit(url, 100, MAX_WIDE);
    const isFirst = !query.get("beforeId") && !query.get("before");
    const latest = await latestSeq();
    const upper = await readUpper(query, latest);
    const older = and(lt(seq, upper), where);
    const [newest] = isFirst ? [] : await readNewest(1, older);
    const end = isFirst ? Date.now() : Date.parse(newest?.created_at ?? "");
    const from = Number.isNaN(end) ? null : isoOf(end - span * HOUR_MS);
    let rows: Message[] = [];
    if (from) {
      // 範圍前最後一則當下界，不然範圍內不到 limit 則時會一路找到最舊的
      const [edge] = await readNewest(1, lt(seq, upper), lt(createdAt, from));
      rows = await readNewest(
        limit,
        older,
        gt(seq, edge?.seq ?? 0),
        gte(createdAt, from),
      );
    }
    const least = Math.min(Number(query.get("min")) || 0, limit);
    if (isFirst && rows.length < least) rows = await readNewest(least, older);
    const oldest = rows[0]?.seq ?? upper;
    const hasMore = await hasAny(lt(seq, oldest), where);
    return {
      items: await view.views(ctx, rows),
      nextCursor: encodeCursor(latest),
      olderCursor: hasMore ? encodeCursor(oldest) : null,
      hasMore,
      from: isFirst ? from : (rows[0]?.created_at ?? null),
    };
  }
  /** 接著上次讀到的往後讀 */
  async function listAfter(
    ctx: RequestScope,
    url: URL,
    where: SQL | undefined,
    cursor: string,
  ) {
    const limit = parseLimit(url);
    const start = decodeCursor(cursor);
    // 先問最新到哪再讀：反過來的話，兩句中間發的訊息會被游標跳過，再也收不到
    const latest = await latestSeq();
    const rows = await readOldest(limit + 1, gt(seq, start), where);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page.at(-1)?.seq ?? start;
    return {
      items: await view.views(ctx, page),
      // 讀完了就推到最新，下次不用再掃看不到的訊息
      nextCursor: encodeCursor(hasMore ? last : Math.max(last, latest)),
      olderCursor: null,
      hasMore,
    };
  }
  async function listNewest(
    ctx: RequestScope,
    url: URL,
    where: SQL | undefined,
  ) {
    const limit = parseLimit(url);
    const before = url.searchParams.get("before");
    const latest = await latestSeq();
    const upper = before ? decodeCursor(before) : latest + 1;
    const rows = await readNewest(limit + 1, lt(seq, upper), where);
    const hasMore = rows.length > limit;
    const page = rows.slice(-limit);
    return {
      items: await view.views(ctx, page),
      nextCursor: encodeCursor(latest),
      olderCursor: hasMore ? encodeCursor(page[0].seq) : null,
      hasMore,
    };
  }
  /** 跟我有關的（我發的、指定我、@所有人、回覆我的）回完整內容，其他只回開頭 */
  async function shorten(me: Person, items: MessageView[]) {
    const parents = items.flatMap((item) => item.replyToMessageId ?? []);
    const rows = parents.length
      ? await orm
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(anyOf(messages.id, parents), eq(messages.author_id, me.id)),
          )
      : [];
    const mine = new Set(rows.map(({ id }) => id));
    return items.map((item) => {
      const { text } = item;
      const isRelated =
        (item.author as { participantId: string }).participantId === me.id ||
        item.audience === "all" ||
        item.recipients.some(({ participantId }) => participantId === me.id) ||
        mine.has(item.replyToMessageId ?? "");
      return isRelated || text.length <= BRIEF_CHARS
        ? item
        : {
            ...item,
            text: `${text.slice(0, BRIEF_CHARS)}…`,
            truncated: true,
            textLength: text.length,
          };
    });
  }
  async function list(ctx: RequestScope, me: Viewer, url: URL) {
    const query = url.searchParams;
    const after = query.get("after");
    const span = Number(query.get("span")) || 0;
    const hasRange = !!query.get("since") || !!query.get("until");
    const isWide = !after && (span > 0 || hasRange);
    if (isWide) parseLimit(url, 100, MAX_WIDE);
    else parseLimit(url); // 先檢查 limit，再檢查 project
    const where = await visible(me, query.get("project"));
    if (!after && hasRange) return listRange(ctx, url, where);
    if (!after && span > 0) return listSpan(ctx, url, where, span);
    const page = after
      ? await listAfter(ctx, url, where, after)
      : await listNewest(ctx, url, where);
    return ["1", "true"].includes(query.get("brief") ?? "")
      ? { ...page, items: await shorten(me, page.items) }
      : page;
  }

  // ---------- 等回覆的訊息 ----------
  /** 收件匣裡消失的訊息後來怎麼了：有人回答，或已經處理、刪除 */
  async function closed(ctx: RequestScope, me: Viewer, ids: string[]) {
    const scope = await access.scope(me);
    const rows = await orm
      .select()
      .from(messages)
      .where(and(anyOf(messages.id, ids), scope));
    const found = rows.map(({ id }) => id);
    const [replies, resolutions, people] = await Promise.all([
      orm
        .select()
        .from(messages)
        .where(
          and(
            anyOf(messages.reply_to, found),
            isNull(messages.deleted_at),
            scope,
          ),
        )
        .orderBy(asc(seq)),
      orm
        .select({ id: decision_resolutions.message_id })
        .from(decision_resolutions)
        .where(anyOf(decision_resolutions.message_id, found)),
      peopleMap(ctx),
    ]);
    const resolved = new Set(resolutions.map(({ id }) => id));
    return rows.flatMap((row) => {
      const id = `message:${row.id}`;
      if (row.deleted_at || resolved.has(row.id))
        return [{ id, status: "expired" }];
      const answer = replies.find(
        (reply) => reply.reply_to === row.id && closesAsk(reply, people),
      );
      if (
        !answer ||
        (stateOf(row.text) !== "waiting" && answer.author_id !== me.id)
      )
        return [];
      return [
        {
          id,
          status: "answered",
          by: answer.author_id,
          name: people.get(answer.author_id)?.name,
          text: headline(answer.text),
        },
      ];
    });
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/messages", async (c) => {
      const url = new URL(c.req.url);
      onlyParams(
        url,
        [
          "limit",
          "after",
          "before",
          "beforeId",
          "span",
          "min",
          "project",
          "brief",
          "since",
          "until",
        ],
        "GET /api/messages",
      );
      return c.json(await list(c.get("ctx"), c.get("me"), url));
    })
    // 這則和前後各 n 則
    .get("/api/messages/:id/around", async (c) => {
      const me = c.get("me");
      const message = await find(me, c.req.param("id"));
      const wanted = Number(new URL(c.req.url).searchParams.get("n")) || 20;
      const limit = Math.min(Math.max(wanted, 1), 50);
      const scope = await access.scope(me);
      const rows = [
        ...(await readNewest(limit, lt(seq, message.seq), scope)),
        message,
        ...(await readOldest(limit, gt(seq, message.seq), scope)),
      ];
      const first = rows[0].seq;
      const last = rows[rows.length - 1].seq;
      const hasOlder = await hasAny(lt(seq, first), scope);
      const newer = await readOldest(1, gt(seq, last), scope);
      return c.json({
        items: await view.views(c.get("ctx"), rows),
        olderCursor: hasOlder ? encodeCursor(first) : null,
        newerCursor: encodeCursor(last),
        hasOlder,
        hasNewer: newer.length > 0,
      });
    })
    .get("/api/messages/:id", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const message = await find(me, c.req.param("id"));
      return c.json({
        ...(await view.view(ctx, message)),
        ...(await permissionsFor(ctx, me, message)),
      });
    })
    .get("/api/response-items/closed", async (c) => {
      const url = new URL(c.req.url);
      onlyParams(url, ["messages"], "GET /api/response-items/closed");
      const ids = (url.searchParams.get("messages") || "")
        .split(",")
        .filter(Boolean);
      if (
        ids.length > MAX_CLOSED ||
        ids.some((id) => !/^msg_[A-Za-z0-9_-]+$/.test(id))
      )
        throw invalid("訊息 ID 格式不符");
      const items = ids.length
        ? await closed(c.get("ctx"), c.get("me"), ids)
        : [];
      return c.json({ items });
    });
  return { routes, list, visible, latestSeq };
}
export type MessageReader = ReturnType<typeof messageReader>;
