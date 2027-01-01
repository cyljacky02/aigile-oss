// 搜尋訊息，和頂欄一次搜尋卡片加訊息。每人每分鐘有次數上限
import { and, desc, gte, ilike, isNull, lt } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { cardList } from "../cards/card-list.ts";
import type { Orm } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { likeArg } from "../knowledge/kb-search.ts";
import type { MessageReader } from "./message-list.ts";
import type { messageViews } from "./message-view.ts";

const PER_MINUTE = 10;
/** 一次最多掃 4 段、每段 5,000 則；沒掃完就回 nextBefore，讓人按「載入更多」 */
const WINDOW = 5000;
const ROUNDS = 4;

interface QuotaDeps {
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  /** 自己一個交易：搜尋是讀取，平常不開交易 */
  inTransaction(work: () => Promise<void>): Promise<void>;
}
/** 搜尋次數記在資料庫，幾份程式共用；超過就丟錯 */
export const searchLimit =
  ({ getJson, setJson, inTransaction }: QuotaDeps) =>
  (me: Person) =>
    inTransaction(async () => {
      const key = `sq:${me.id}`;
      const now = Date.now();
      const saved = (await getJson(key)) as {
        start: number;
        n: number;
      } | null;
      const { start, n } =
        saved && now - saved.start < 60_000 ? saved : { start: now, n: 0 };
      if (n >= PER_MINUTE) {
        const wait = Math.max(1, Math.ceil((start + 60_000 - now) / 1000));
        throw new ApiError(
          429,
          "SEARCH_LIMIT",
          `搜尋太頻繁：每人每分鐘最多 ${PER_MINUTE} 次，請 ${wait} 秒後再試。`,
          { retryAfter: wait },
        );
      }
      await setJson(key, { start, n: n + 1 });
    });

interface Deps {
  orm: Orm;
  parseLimit(url: URL, standard: number, max: number): number;
  projectsOf(person: Person): string[];
  searchQuota(me: Person): Promise<void>;
  listCards: ReturnType<typeof cardList>["list"];
  reader: Pick<MessageReader, "visible" | "latestSeq">;
  view: Pick<ReturnType<typeof messageViews>, "views">;
}

export function messageSearch({
  orm,
  parseLimit,
  projectsOf,
  searchQuota,
  listCards,
  reader,
  view,
}: Deps) {
  function readWords(query: URLSearchParams, isEnough = false) {
    const words = (query.get("q") || "").trim();
    if ((words.length < 2 && !isEnough) || words.length > 50)
      throw invalid("q 需為 2～50 字");
    return words;
  }
  /** before：往更早找的起點，上一頁回的 nextBefore */
  async function searchMessages(
    ctx: RequestScope,
    me: Viewer,
    words: string,
    limit: number,
    { project, before }: { project: string | null; before: string | null },
  ) {
    const where = and(
      isNull(messages.deleted_at),
      ilike(messages.text, likeArg(words)),
      await reader.visible(me, project),
    );
    let upper =
      Number.parseInt(before || "", 10) || (await reader.latestSeq()) + 1;
    const found = [];
    let scanned = 0;
    let nextBefore: number | null = null;
    for (let round = 0; round < ROUNDS && upper > 1; round++) {
      const lower = Math.max(1, upper - WINDOW);
      found.push(
        ...(await orm
          .select()
          .from(messages)
          .where(and(gte(messages.seq, lower), lt(messages.seq, upper), where))
          .orderBy(desc(messages.seq))
          .limit(limit + 1 - found.length)),
      );
      scanned += upper - lower;
      if (found.length > limit) {
        nextBefore = found[limit - 1].seq;
        break;
      }
      upper = lower;
      nextBefore = upper > 1 ? upper : null;
    }
    return {
      items: await view.views(ctx, found.slice(0, limit)),
      hasMore: nextBefore !== null,
      nextBefore: nextBefore === null ? null : String(nextBefore),
      scanned,
    };
  }

  const routes = new Hono<ApiEnv>()
    // only=cards／messages：只更新那一段。cardOffset、before：接著上一次的往下讀，不另外算次數
    .get("/api/search", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const url = new URL(c.req.url);
      const query = url.searchParams;
      const project = query.get("project");
      const only = query.get("only");
      // 管理員在沒加入的專案裡搜尋，結果要包含這個專案；沒有權限的人不受影響
      if (project) Object.assign(me, { also: project });
      const isDigit =
        /^[1-9]$/.test((query.get("q") || "").trim()) &&
        projectsOf(me).includes(project ?? "");
      const words = readWords(query, isDigit);
      const before = query.get("before");
      const offset = Math.max(
        0,
        Number.parseInt(query.get("cardOffset") || "0", 10) || 0,
      );
      if (!before && !(Number(query.get("cardOffset")) > 0))
        await searchQuota(me);
      const limit = parseLimit(url, 20, 50);
      const cards =
        only === "messages"
          ? null
          : await listCards(
              ctx,
              me,
              new URLSearchParams({
                q: words,
                limit: String(limit),
                include: "archived",
                offset: String(offset),
              }),
              { quota: false, searchProject: project, search: true },
            );
      const found =
        isDigit || only === "cards"
          ? null
          : await searchMessages(ctx, me, words, limit, {
              project: null,
              before,
            });
      return c.json({
        cards: cards?.items ?? [],
        cardTotal: cards?.total ?? cards?.items.length ?? 0,
        cardsMore: !!cards?.hasMore,
        messages: found?.items ?? [],
        messagesMore: !!found?.nextBefore,
        nextBefore: found?.nextBefore ?? null,
      });
    })
    .get("/api/search/messages", async (c) => {
      const me = c.get("me");
      const url = new URL(c.req.url);
      const words = readWords(url.searchParams);
      await searchQuota(me);
      return c.json(
        await searchMessages(c.get("ctx"), me, words, parseLimit(url, 20, 50), {
          project: url.searchParams.get("project"),
          before: url.searchParams.get("before"),
        }),
      );
    });
  return { routes };
}
