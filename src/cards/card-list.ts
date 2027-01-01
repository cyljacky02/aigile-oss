// 卡片清單：篩選、搜尋、看板順序、增量同步、張數。GET /api/cards、合併搜尋和收件匣都用
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import type { cardActions } from "./card-actions.ts";
import type { cardLinks } from "./card-links.ts";
import { topOfColumnsFirst } from "./card-order.ts";
import type { cardParents } from "./card-parents.ts";
import type { CardTools } from "./card-tools.ts";
import {
  CLOSED,
  DECISION,
  isClosed,
  latestOf,
  NOTE,
  UNFINISHED,
  type Card,
  type CardViews,
} from "./card-view.ts";
import { anyOf, type Orm } from "../db/client.ts";
import { card_flows, card_log, cards, projects } from "../db/schema.ts";
import { likeArg } from "../knowledge/kb-search.ts";
import type { projectBoard } from "./project-board.ts";
import { isBrief, slimCardList } from "../mcp/slim.ts";

const NOT_ARCHIVED = [...UNFINISHED, "已完成"];
const MAX_OFFSET = 100_000;
/** 剛排完順序的卡在增量裡再帶一次：可能在上次同步讀完之後才寫進去 */
const REORDER_MS = 10_000;

type Scope = Partial<RequestScope>;
export interface ListOptions {
  /** 算進每人每分鐘的搜尋次數 */
  quota?: boolean;
  /** 搜尋純數字時，當成這個專案的卡號 */
  searchProject?: string | null;
  /** 合併搜尋：沒結案的排前面 */
  search?: boolean;
}
interface Deps {
  orm: Orm;
  /** 滿 7 天的卡自動封存，順便補送通知；有間隔，不會每次都做 */
  maybeArchive(ctx: Scope): Promise<void>;
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf: {
    (person: Person): string[];
    /** 沒指定專案時列哪些：加入的，加上畫面正開著的 */
    shown(person: Person): string[];
  };
  /** ?project= 指的專案；null＝不用限制 */
  projectsIn(project: string | null, me: Person): string[] | null;
  isolatedFrom(me: Person): boolean;
  workspaceOf(person: Person): string;
  /** 看得到的私人專案 */
  accessList(me: Person): string[];
  parseLimit(
    url: { searchParams: URLSearchParams },
    standard: number,
    max: number,
  ): number;
  searchQuota(me: Person): Promise<void>;
  cardSeqByKey(key: string): Promise<number | null>;
  claimsOf(
    seqs: number[],
  ): Promise<Map<number, { by: string; at: string } | null>>;
  /** 流程管的卡：欄與那一句話 */
  flowViews(list: Card[], ctx: Scope): Promise<Map<number, object>>;
  /** 專案的流程還沒設好時給 AI 的提醒 */
  flowWarning(project: string): Promise<string | null>;
  /** 看板一次最多載入幾張 */
  boardLimit: number;
  tools: Pick<CardTools, "load" | "readStatus" | "readType">;
  views: CardViews;
  board: Pick<ReturnType<typeof projectBoard>, "columnKeys" | "cardFields">;
  links: Pick<ReturnType<typeof cardLinks>, "summaries">;
  parents: Pick<ReturnType<typeof cardParents>, "summaries">;
  actions: Pick<ReturnType<typeof cardActions>, "noteView">;
}

/** 在這些專案裡；一個都沒有就什麼都不符合 */
const inProjects = (ids: string[]) =>
  ids.length ? inArray(cards.project, ids) : sql`false`;
const newestFirst = (a: Card, b: Card) =>
  a.updated_at < b.updated_at
    ? 1
    : a.updated_at > b.updated_at
      ? -1
      : b.seq - a.seq;
/** since＝時間，或上一頁最後一張的「時間|序號」 */
function readSince(raw: string | null) {
  if (!raw) return null;
  const [at, seq] = raw.split("|");
  return { at, seq: /^\d+$/.test(seq ?? "") ? Number(seq) : null };
}

export function cardList({
  orm,
  maybeArchive,
  peopleMap,
  projectsOf,
  projectsIn,
  isolatedFrom,
  workspaceOf,
  accessList,
  parseLimit,
  searchQuota,
  cardSeqByKey,
  claimsOf,
  flowViews,
  flowWarning,
  boardLimit,
  tools,
  views,
  board,
  links,
  parents,
  actions,
}: Deps) {
  const readCards = (...conditions: (SQL | undefined)[]) =>
    orm
      .select()
      .from(cards)
      .where(and(...conditions));
  /** 刪掉的、別的工作區的、看不到的私人專案都不列 */
  const isReadable = (me: Person) =>
    notExists(
      orm
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.id, cards.project),
            or(
              sql`${projects.deleted_at} is not null`,
              ne(projects.workspace_id, workspaceOf(me)),
              and(
                eq(projects.visibility, "private"),
                sql`${projects.id} <> all(${sql.param(accessList(me))})`,
              ),
            ),
          ),
        ),
    );

  // ---------- 篩選 ----------
  const isUnverified = and(
    eq(cards.status, "已完成"),
    isNull(cards.verified_at),
    notInArray(cards.type, [DECISION, NOTE]),
  );
  function statusFilter(query: URLSearchParams) {
    const status = query.get("status");
    const column = query.get("column");
    // 看板的「等確認」那一欄：待確認＋做完還沒驗收，跟 counts.byColumn 同一個算法
    if (column) {
      if (column !== "待確認" || status || query.get("since"))
        throw invalid(
          "column 只能是「待確認」，而且不能跟 status、since 一起用",
        );
      return and(
        or(eq(cards.status, "待確認"), isUnverified),
        ne(cards.type, NOTE),
      );
    }
    if (status === "open")
      return query.has("order")
        ? or(inArray(cards.status, UNFINISHED), isUnverified)
        : inArray(cards.status, UNFINISHED);
    if (status) return eq(cards.status, tools.readStatus(status));
    return query.get("since") || query.get("include") === "archived"
      ? undefined
      : inArray(cards.status, NOT_ARCHIVED);
  }
  function assertBoardOrder(query: URLSearchParams) {
    const allowed =
      query.get("order") === "board" &&
      (query.get("column") || query.get("status") === "open") &&
      !query.get("owner") &&
      !query.get("since");
    if (!allowed)
      throw invalid(
        "order 只能是 board，並搭配 status=open 或 column，不能跟 owner、since 一起用",
      );
  }
  function typeFilter(me: Person, type: string | null) {
    if (type) return eq(cards.type, tools.readType(type));
    return me.kind === "human" ? undefined : ne(cards.type, NOTE); // AI 平常的列表、增量不含
  }
  async function parentFilter(me: Viewer, id: string | null) {
    if (id === null) return undefined;
    const parent = await tools.load(id, me);
    if (!projectsOf(me).includes(parent.project ?? ""))
      throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
    return and(
      eq(cards.parent_seq, parent.seq),
      eq(cards.project, parent.project ?? ""),
    );
  }
  /** 標題、下一步包含這幾個字，或就是這個卡號（MAIN-12、C-xxx；在專案裡搜可以只打數字） */
  async function wordFilter(
    me: Person,
    query: URLSearchParams,
    { quota = true, searchProject = null }: ListOptions,
  ) {
    const words = (query.get("q") || "").trim();
    if (!words) return null;
    const project = searchProject ?? query.get("project") ?? "";
    const number = /^\d+$/.test(words) ? Number(words) : 0;
    const isNumber =
      Number.isSafeInteger(number) &&
      number > 0 &&
      projectsOf(me).includes(project);
    if ([...words].length < 2 && !isNumber) throw invalid("搜尋至少 2 個字");
    if (quota) await searchQuota(me);
    const old = /^C-(\d+)$/i.exec(words);
    const seq =
      (await cardSeqByKey(words)) ?? (old ? Number(old[1]) - 100 : null);
    const exact =
      seq !== null
        ? eq(cards.seq, seq)
        : isNumber
          ? and(eq(cards.project, project), eq(cards.proj_no, number))
          : undefined;
    return {
      exact,
      isExact: (card: Card) =>
        seq !== null
          ? card.seq === seq
          : isNumber && card.project === project && card.proj_no === number,
      filter: or(
        ilike(cards.title, likeArg(words)),
        ilike(cards.next, likeArg(words)),
        exact,
      ),
    };
  }

  // ---------- 張數 ----------
  /** 已封存總數、未結案總數，和各專案每個狀態、看板每一欄真正有幾張（看板載不完時補數字用） */
  async function countCards(me: Person, project: string | null) {
    const shown = projectsOf.shown(me);
    const mine =
      !project && shown.length < projectsOf(me).length
        ? shown
        : isolatedFrom(me)
          ? projectsOf(me)
          : null;
    const visible = and(
      isReadable(me),
      mine ? inProjects(mine) : undefined,
      me.kind === "human" ? undefined : ne(cards.type, NOTE),
    );
    const [archived, rows] = await Promise.all([
      orm.$count(cards, and(eq(cards.status, "已封存"), visible)),
      readCards(inArray(cards.status, NOT_ARCHIVED), visible),
    ]);
    const { columnOf } = await views.readColumns(rows);
    const openByProject: Record<string, number> = {};
    const byStatus: Record<string, Record<string, number>> = {};
    const byColumn: Record<string, Record<string, number>> = {};
    const add = (counts: Record<string, number>, key: string) => {
      counts[key] = (counts[key] ?? 0) + 1;
    };
    for (const card of rows) {
      const id = String(card.project);
      add((byStatus[id] ??= {}), card.status);
      if (!isClosed(card)) add(openByProject, id);
      if (card.type !== NOTE) add((byColumn[id] ??= {}), columnOf(card));
    }
    return {
      archived,
      open: Object.values(openByProject).reduce((sum, n) => sum + n, 0),
      openByProject,
      byStatus,
      byColumn,
      boardLimit,
    };
  }

  // ---------- 看板、增量 ----------
  /** 看板的卡：流程走完的不算「等確認」。board：各欄從最上面開始取 */
  async function boardPool(
    filter: SQL | undefined,
    column: string | null,
    inBoardOrder: boolean,
  ) {
    const all = await readCards(filter);
    const { columnOf } = await views.readColumns(all);
    const pool = all.filter((card) =>
      column ? columnOf(card) === column : columnOf(card) !== "已完成",
    );
    if (!inBoardOrder) return pool;
    // 做完還沒驗收的放在「等確認」；備忘固定放在第一個待辦欄（跟網頁的 columnOfCard 一致）
    const shownAs = (card: Card) =>
      columnOf(card) === "待確認" && card.status === "已完成"
        ? { ...card, status: "待確認", status_id: null }
        : card.type === NOTE
          ? { ...card, status: "待處理", status_id: null }
          : card;
    const keys = await board.columnKeys(pool.map(shownAs));
    const sorted: Card[] = topOfColumnsFirst(pool, ({ seq }: Card) =>
      keys.get(seq),
    );
    return sorted;
  }
  /**
   * 增量裡要另外帶的卡，updated_at 沒變所以查不到：現在過時的、只改了順序的。
   * AI 不帶順序：排順序不算卡片有變，不該讓輪詢的 AI 以為有事要處理
   */
  async function extraSince(
    me: Person,
    since: string,
    have: Card[],
    stale: Iterable<number>,
    visible: SQL | undefined,
    withNotes: boolean,
  ) {
    const justNow = new Date(Date.now() - REORDER_MS).toISOString();
    const reordered = new Set(
      me.kind === "human"
        ? (
            await orm
              .select({ seq: cards.seq })
              .from(cards)
              .where(
                or(
                  gt(cards.board_moved_at, since),
                  gt(cards.board_moved_at, justNow),
                ),
              )
          ).map(({ seq }) => seq)
        : [],
    );
    const listed = new Set(have.map(({ seq }) => seq));
    const missing = [...new Set([...stale, ...reordered])].filter(
      (seq) => !listed.has(seq),
    );
    const extra = missing.length
      ? (await readCards(anyOf(cards.seq, missing), visible)).filter(
          (card) =>
            (me.kind === "human" || card.type !== NOTE || withNotes) &&
            (!isolatedFrom(me) || projectsOf(me).includes(card.project ?? "")),
        )
      : [];
    // 游標跟著往前，不然沒有別的更新時會一直重送
    const movedAt = latestOf(
      ...[...have, ...extra].map(({ seq, board_moved_at }) =>
        reordered.has(seq) ? board_moved_at : null,
      ),
    );
    return { extra, movedAt };
  }
  async function notesByCard(list: Card[], people: People) {
    const rows = list.length
      ? await orm
          .select()
          .from(card_log)
          .where(
            and(
              eq(card_log.via, "紀錄"),
              anyOf(
                card_log.card_seq,
                list.map(({ seq }) => seq),
              ),
            ),
          )
          .orderBy(asc(card_log.id))
      : [];
    return Map.groupBy(
      rows.map((row) => {
        const { at, by, text } = actions.noteView(people, row);
        return { seq: row.card_seq, note: { at, by, text } };
      }),
      ({ seq }) => seq,
    );
  }

  // ---------- 清單 ----------
  async function list(
    ctx: Scope,
    me: Viewer,
    query: URLSearchParams,
    options: ListOptions = {},
  ) {
    await maybeArchive(ctx);
    const limit = parseLimit({ searchParams: query }, 100, 200);
    const offset = Math.min(
      Math.max(Number.parseInt(query.get("offset") || "0", 10) || 0, 0),
      MAX_OFFSET,
    );
    const byStatus = statusFilter(query);
    const inBoardOrder = query.has("order");
    if (inBoardOrder) assertBoardOrder(query);
    const since = readSince(query.get("since"));
    const project = query.get("project");
    const owner = query.get("owner");
    const flowId = query.get("flowId");
    const type = query.get("type");
    const byType = typeFilter(me, type);
    const wanted = projectsIn(project, me);
    const inWanted = and(
      isReadable(me),
      wanted ? inProjects(wanted) : undefined,
    );
    const byParent = await parentFilter(me, query.get("parent"));
    const words = await wordFilter(me, query, options);
    const filter = and(
      inWanted,
      byStatus,
      owner ? eq(cards.owner_id, owner) : undefined,
      byType,
      since
        ? or(
            gt(cards.updated_at, since.at),
            since.seq === null
              ? undefined
              : and(eq(cards.updated_at, since.at), gt(cards.seq, since.seq)),
          )
        : undefined,
      isolatedFrom(me) ? inProjects(projectsOf(me)) : undefined,
      byParent,
      flowId === null
        ? undefined
        : inArray(
            cards.seq,
            orm
              .select({ seq: card_flows.card_seq })
              .from(card_flows)
              .where(eq(card_flows.flow_id, flowId)),
          ),
      words?.filter,
    );

    // 看板的欄要看流程，不能只靠 SQL：全部讀出來排好再分頁
    const column = query.get("column");
    const pool =
      column || inBoardOrder
        ? await boardPool(filter, column, inBoardOrder)
        : null;
    if (pool && !inBoardOrder)
      pool.sort(
        (a, b) =>
          Number(words?.isExact(b) ?? 0) - Number(words?.isExact(a) ?? 0) ||
          newestFirst(a, b),
      );
    const first = (condition: SQL) =>
      sql`case when ${condition} then 0 else 1 end`;
    const rows = pool
      ? pool.slice(offset, offset + limit + 1)
      : await readCards(filter)
          .orderBy(
            ...(since
              ? [asc(cards.updated_at), asc(cards.seq)] // 照時間順序，才不會跨過 nextSince 游標
              : [
                  ...(words?.exact ? [first(words.exact)] : []),
                  ...(options.search
                    ? [first(notInArray(cards.status, CLOSED))]
                    : []),
                  desc(cards.updated_at),
                  desc(cards.seq),
                ]),
          )
          .limit(limit + 1)
          .offset(offset);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    // 互不相關的讀取一起送；在交易裡（MCP）會自動排隊
    const [people, stale] = await Promise.all([
      peopleMap(ctx),
      views.staleHints(),
    ]);
    const withNotes = type === NOTE; // 主動查人類紀錄：一次拿全部，含紀錄
    const { extra, movedAt } = since
      ? await extraSince(me, since.at, page, stale.keys(), inWanted, withNotes)
      : { extra: [], movedAt: null };
    const shown = [...page, ...extra];
    const isMember = (id: string | null) => projectsOf(me).includes(id ?? "");
    const claimable = shown.filter(
      (card) => !isClosed(card) && card.type !== DECISION && card.type !== NOTE,
    );
    const [
      counts,
      merged,
      notes,
      claims,
      reports,
      linkSums,
      talks,
      flows,
      fields,
      families,
      total,
      warning,
    ] = await Promise.all([
      query.get("counts") === "1" ? countCards(me, project) : null,
      views.mergedInto(shown),
      withNotes ? notesByCard(shown, people) : null,
      claimsOf(claimable.map(({ seq }) => seq)),
      views.reportsOf(shown),
      links.summaries(shown, me),
      views.lastTalk(shown.map(({ seq }) => seq)),
      flowViews(shown, ctx),
      board.cardFields(shown),
      parents.summaries(shown.filter((card) => isMember(card.project))),
      words ? orm.$count(cards, filter) : undefined,
      me.kind !== "human" && project && isMember(project)
        ? flowWarning(project)
        : null,
    ]);
    return {
      ...(warning ? { flowWarning: warning } : {}),
      items: shown.map((card) => {
        const { seq } = card;
        const claim = claims.get(seq);
        const flow = flows.get(seq);
        const linkSum = linkSums.get(seq);
        const report = reports.get(seq);
        return {
          ...views.view(card, people, merged.get(seq)),
          ...views.staleHintOf(card, stale),
          ...fields.get(seq),
          ...families.get(seq),
          lastActivityAt: latestOf(
            card.updated_at,
            talks.get(seq)?.at,
            stale.get(seq)?.latestMessageAt,
          ),
          ...(flow ? { flow } : {}),
          ...(linkSum ? { linkSum } : {}),
          ...(claim ? { claim: views.markOf(people, claim.by, claim.at) } : {}),
          ...(report ? { report } : {}),
          ...(notes
            ? { notes: (notes.get(seq) ?? []).map(({ note }) => note) }
            : {}),
        };
      }),
      hasMore,
      ...(total === undefined ? {} : { total }),
      ...(counts ? { counts } : {}),
      nextSince: nextSince(),
    };
    /** 下次增量從哪裡開始 */
    function nextSince() {
      const newest = (list: Card[]) =>
        latestOf(...list.map(({ updated_at }) => updated_at));
      if (inBoardOrder) return offset ? null : newest(pool ?? []);
      const last = page.at(-1);
      if (hasMore && last) return `${last.updated_at}|${last.seq}`;
      return latestOf(newest(page), movedAt, since?.at);
    }
  }

  // brief=1 回給 AI 的精簡版（跟 MCP 同一份）；網頁不帶
  const routes = new Hono<ApiEnv>().get("/api/cards", async (c) => {
    const url = new URL(c.req.url);
    const body = await list(c.get("ctx"), c.get("me"), url.searchParams);
    return c.json(isBrief(url) ? slimCardList(body) : body);
  });
  return { routes, list };
}
