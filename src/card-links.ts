// 卡片關聯：前置卡（這張要等它）、這張擋住的、關聯卡。被擋只提醒，不擋接單；前置卡都完成時通知負責人一次。
// card_links：blocked_by＝from 要等 to 做完；related 存成 from_seq < to_seq（不分方向）
import {
  and,
  asc,
  count,
  eq,
  gt,
  gte,
  inArray,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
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
  app_settings,
  card_links as links,
  card_log,
  card_msgs,
  cards,
} from "./db/schema.ts";

const KINDS = ["blockedBy", "blocks", "related"] as const;
const CLOSED = ["已完成", "已封存"];
/** 還擋著別人的；舊資料可能有「已取消」，不算結案也不擋人 */
const UNFINISHED = ["待整理", "待處理", "進行中", "待確認", "受阻"];
const NOTE = "人類紀錄";
const UNBLOCK_LOG = "前置卡"; // card_log.via
const QUEUE = "unblockq:"; // app_settings 的鍵：還沒送出的「前置卡都完成」通知
const MAX_CHAIN = 2000;

type Card = typeof cards.$inferSelect;
type CardKey = Pick<Card, "seq" | "project" | "proj_no">;
/** 背景工作沒有請求，傳空的 */
type Scope = Partial<RequestScope>;
interface LinkedCard {
  cardId: string;
  title: string;
  status: string;
  owner: object | null;
}
type LinkGroups = Record<(typeof KINDS)[number], LinkedCard[]>;
/** 待送的通知。ev：這次解除的代號（前置卡最後完成的時間） */
interface UnblockNotice {
  seq: number;
  by: string;
  card: string;
  st: string;
  /** 前置卡不只一張 */
  all: boolean;
  ev: string;
}

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  peopleMap(ctx: Scope, needed?: string[]): Promise<People>;
  projectsOf(person: Person): string[];
  isolatedFrom(me: Person): boolean;
  projectName(id: string): string;
  createMessage(
    ctx: Scope,
    me: Person,
    message: {
      text: string;
      requestId: string;
      recipientIds: string[];
      project: string | null;
    },
  ): Promise<{ message: { messageId: string } }>;
  /** cards.js 的卡片共用函式，那一塊搬到 TypeScript 時一起整理 */
  tools: {
    keyOf(card: CardKey): string;
    /** 去掉標題開頭的 [專案] */
    plainTitle(title: string): string;
    personRef(people: People, id: string | null): object | null;
    /** 用卡號找；看不到的當成找不到 */
    load(id: string, me: Person): Promise<Card>;
    canEdit(me: Person, card: Card): boolean;
  };
}

const isClosed = ({ status }: Pick<Card, "status">) => CLOSED.includes(status);
const isBlocking = eq(links.kind, "blocked_by");
const isBetween = (a: Card, b: Card) =>
  or(
    and(eq(links.from_seq, a.seq), eq(links.to_seq, b.seq)),
    and(eq(links.from_seq, b.seq), eq(links.to_seq, a.seq)),
  );
const waitingOn = ({ blockedBy }: LinkGroups) =>
  blockedBy
    .filter((card) => !isClosed(card))
    .map(({ cardId, status }) => `${cardId}（${status}）`)
    .join("、");
/** 還在等哪些前置卡；沒有就 null */
export function waitingHint(card: Pick<Card, "status">, groups: LinkGroups) {
  const waiting = isClosed(card) ? "" : waitingOn(groups);
  return waiting
    ? `這張還在等 ${waiting}。可以先做不受影響的部分，或改做別張；平台不會擋接單。`
    : null;
}

export function cardLinks({
  orm,
  readJson,
  guard,
  nowIso,
  peopleMap,
  projectsOf,
  isolatedFrom,
  projectName,
  createMessage,
  tools: { keyOf, plainTitle, personRef, load, canEdit },
}: Deps) {
  const canSee = (me: Person, card: Pick<Card, "project" | "type">) =>
    (!isolatedFrom(me) || projectsOf(me).includes(card.project ?? "")) &&
    (card.type !== NOTE || me.kind === "human");
  async function cardBySeq(seq: number) {
    const [card] = await orm.select().from(cards).where(eq(cards.seq, seq));
    return card as Card | undefined; // 沒有這張卡，陣列型別看不出來
  }

  // ---------- 讀 ----------
  /** 一張卡的三組關聯；看不到的卡不列 */
  async function linksOf(
    { seq }: Pick<Card, "seq">,
    me: Person,
    people: People,
  ) {
    const rows = await orm
      .select({ link: links, card: cards })
      .from(links)
      .innerJoin(
        cards,
        or(
          and(eq(links.from_seq, seq), eq(cards.seq, links.to_seq)),
          and(eq(links.to_seq, seq), eq(cards.seq, links.from_seq)),
        ),
      )
      .orderBy(asc(links.created_at), asc(cards.seq));
    const groups: LinkGroups = { blockedBy: [], blocks: [], related: [] };
    for (const { link, card } of rows) {
      if (!canSee(me, card)) continue;
      const group =
        link.kind === "related"
          ? "related"
          : link.from_seq === seq
            ? "blockedBy"
            : "blocks";
      groups[group].push({
        cardId: keyOf(card),
        title: plainTitle(card.title),
        status: card.status,
        owner: personRef(people, card.owner_id),
      });
    }
    return groups;
  }
  /** [接單] 回覆用：還在等的前置卡，沒有就 null */
  async function waitingOf(seq: number, me: Person) {
    const card = await cardBySeq(seq);
    if (!card || isClosed(card)) return null;
    const waiting = waitingOn(await linksOf(card, me, await peopleMap({})));
    return waiting ? `⏳ 這張還在等 ${waiting}。` : null;
  }
  /** 看板用的摘要：waiting＝還沒完成的前置卡號；blocks＝擋住幾張還沒完成的卡（只算看得到的） */
  async function summaries(list: Card[], me: Person) {
    const sums = new Map<number, { waiting: string[]; blocks: number }>();
    const open = new Set(
      list
        .filter((card) => !isClosed(card) && card.type !== NOTE)
        .map(({ seq }) => seq),
    );
    if (!open.size) return sums;
    const waiter = alias(cards, "waiter");
    const blocker = alias(cards, "blocker");
    const rows = await orm
      .select({ waiter, blocker })
      .from(links)
      .innerJoin(waiter, eq(waiter.seq, links.from_seq))
      .innerJoin(blocker, eq(blocker.seq, links.to_seq))
      .where(
        and(
          isBlocking,
          or(anyOf(links.from_seq, [...open]), anyOf(links.to_seq, [...open])),
        ),
      );
    const sumOf = (seq: number) => {
      const sum = sums.get(seq) ?? { waiting: [], blocks: 0 };
      sums.set(seq, sum);
      return sum;
    };
    const counts = (card: Card) => !isClosed(card) && canSee(me, card);
    for (const row of rows) {
      if (open.has(row.waiter.seq) && counts(row.blocker))
        sumOf(row.waiter.seq).waiting.push(keyOf(row.blocker));
      if (open.has(row.blocker.seq) && counts(row.waiter))
        sumOf(row.blocker.seq).blocks++;
    }
    return sums;
  }
  /** 一路往上（這張在等的）或往下（在等這張的）所有卡 */
  async function chainOf(seq: number, direction: "up" | "down") {
    const [from, to] =
      direction === "up"
        ? [links.from_seq, links.to_seq]
        : [links.to_seq, links.from_seq];
    const found = new Set<number>();
    let front = [seq];
    while (front.length && found.size < MAX_CHAIN) {
      const rows = await orm
        .select({ seq: to })
        .from(links)
        .where(and(isBlocking, anyOf(from, front)));
      front = [...new Set(rows.map((row) => row.seq))].filter(
        (next) => next !== seq && !found.has(next),
      );
      for (const next of front) found.add(next);
    }
    return found;
  }
  async function keysOf(seqs: Set<number>) {
    if (!seqs.size) return [];
    const rows = await orm
      .select()
      .from(cards)
      .where(anyOf(cards.seq, [...seqs]));
    return rows.map(keyOf);
  }

  // ---------- 改 ----------
  function assertCanLink(me: Person, card: Card, other: Card) {
    if (me.kind !== "human" && !canEdit(me, card) && !canEdit(me, other))
      throw new ApiError(
        403,
        "NOT_CARD_OWNER",
        "AI 只能替自己負責（或自己建立、還沒指派）的卡加關聯；兩張都不是你的，請負責人或 PO 加。",
      );
  }
  /** 看板標記跟著變：只動 updated_at，不動 version（別人編輯中不會撞版本） */
  async function touch(seqs: number[], at: string) {
    if (seqs.length)
      await orm
        .update(cards)
        .set({ updated_at: at })
        .where(anyOf(cards.seq, seqs));
  }
  /** 兩張卡各記一筆 */
  async function logBoth(me: Person, entries: [card: Card, text: string][]) {
    const at = nowIso();
    await orm.insert(card_log).values(
      entries.map(([{ seq }, text]) => ({
        card_seq: seq,
        at,
        by_id: me.id,
        via: me.kind === "human" ? "網頁" : "API",
        text,
      })),
    );
    await touch(
      entries.map(([{ seq }]) => seq),
      at,
    );
  }
  async function resultOf(c: Context<ApiEnv>, card: Card) {
    const groups = await linksOf(
      card,
      c.get("me"),
      await peopleMap(c.get("ctx")),
    );
    return {
      cardId: keyOf(card),
      links: groups,
      waitingHint: waitingHint(card, groups),
    };
  }
  const loadOther = (id: string, me: Person) =>
    load(id, me).catch((error: unknown) => {
      throw error instanceof ApiError && error.status === 404
        ? new ApiError(404, "NOT_FOUND", `找不到 ${id}`)
        : error;
    });

  const LINKS = "/api/cards/:id/links";
  const routes = new Hono<ApiEnv>()
    .get(LINKS, async (c) => {
      await guard(c);
      const card = await load(c.req.param("id"), c.get("me"));
      // 加關聯視窗用來先標「會變互相等」；downstream：直接或間接在等這張的卡
      return c.json({
        ...(await resultOf(c, card)),
        upstream: await keysOf(await chainOf(card.seq, "up")),
        downstream: await keysOf(await chainOf(card.seq, "down")),
      });
    })
    .post(LINKS, async (c) => {
      await guard(c);
      const me = c.get("me");
      const body = await readJson(c.req.raw);
      const card = await load(c.req.param("id"), me);
      const kind = KINDS.find((item) => item === body.kind);
      if (!kind)
        throw invalid(
          `kind 需為：${KINDS.join("、")}（blockedBy＝這張要等它、blocks＝這張擋住它、related＝關聯卡）`,
        );
      if (!body.cardId)
        throw invalid("cardId 為必填：要連到哪張卡，例如 MAIN-12");
      const other = await loadOther(String(body.cardId), me);
      if (other.seq === card.seq)
        throw new ApiError(400, "LINK_SELF", "不能連到自己。");
      if (card.type === NOTE || other.type === NOTE)
        throw new ApiError(
          400,
          "LINK_NOTE",
          "人類紀錄卡不能加關聯（AI 看不到）；請先整理成一般卡片。",
        );
      assertCanLink(me, card, other);
      const [linked] = await orm
        .select()
        .from(links)
        .where(isBetween(card, other));
      if (linked)
        throw new ApiError(
          409,
          "LINK_EXISTS",
          `${keyOf(card)} 和 ${keyOf(other)} 已經連過了；要改種類請先移除再加。`,
        );
      const [from, to] = {
        blockedBy: [card, other],
        blocks: [other, card],
        related: card.seq < other.seq ? [card, other] : [other, card],
      }[kind];
      if (kind !== "related" && (await chainOf(to.seq, "up")).has(from.seq))
        throw new ApiError(
          409,
          "LINK_CYCLE",
          `${keyOf(to)} 已經在等 ${keyOf(from)}，加了會變成互相等，不能加。`,
        );
      await orm.insert(links).values({
        from_seq: from.seq,
        to_seq: to.seq,
        kind: kind === "related" ? "related" : "blocked_by",
        created_by: me.id,
        created_at: nowIso(),
      });
      const added = {
        blockedBy: (key: string) => `設 ${key} 為前置卡`,
        blocks: (key: string) => `設這張擋住 ${key}`,
        related: (key: string) => `加關聯卡 ${key}`,
      };
      const reverse = {
        blockedBy: "blocks",
        blocks: "blockedBy",
        related: "related",
      } as const;
      await logBoth(me, [
        [card, added[kind](keyOf(other))],
        [other, added[reverse[kind]](keyOf(card))],
      ]);
      return c.json(await resultOf(c, card), 201);
    })
    .delete(`${LINKS}/:other`, async (c) => {
      await guard(c);
      const me = c.get("me");
      const card = await load(c.req.param("id"), me);
      const other = await loadOther(c.req.param("other"), me);
      assertCanLink(me, card, other);
      const [link] = await orm
        .delete(links)
        .where(isBetween(card, other))
        .returning();
      if (!link)
        throw new ApiError(
          404,
          "LINK_NOT_FOUND",
          `${keyOf(card)} 和 ${keyOf(other)} 沒有關聯。`,
        );
      const removed = (of: Card, key: string) =>
        link.kind === "related"
          ? `移除關聯卡 ${key}`
          : link.from_seq === of.seq
            ? `移除前置卡 ${key}`
            : `移除這張擋住的 ${key}`;
      await logBoth(me, [
        [card, removed(card, keyOf(other))],
        [other, removed(other, keyOf(card))],
      ]);
      return c.json(await resultOf(c, card));
    });

  // ---------- 前置卡都完成的通知 ----------
  /** 還有幾張前置卡沒完成、一共幾張、最後一張什麼時候完成 */
  async function blockersOf(seq: number) {
    const [found] = await orm
      .select({
        total: count(),
        open: count(
          sql`case when ${inArray(cards.status, UNFINISHED)} then 1 end`,
        ),
        last: sql<
          string | null
        >`max(coalesce(${cards.done_at}, ${cards.updated_at}))`,
      })
      .from(links)
      .innerJoin(cards, eq(cards.seq, links.to_seq))
      .where(and(isBlocking, eq(links.from_seq, seq)));
    return found;
  }
  /**
   * 卡片結案或重開之後：在等它的卡看板標記要變；結案時，最後一張前置卡完成就通知被擋卡的負責人一次（AI 會被叫醒）。
   * 時間軸紀錄和待送通知跟這次結案同一個交易，送失敗也不會漏
   */
  async function statusChanged(
    ctx: Scope,
    me: Person,
    card: Card,
    status: string,
  ) {
    const waiters = await orm
      .select({ card: cards })
      .from(links)
      .innerJoin(cards, eq(cards.seq, links.from_seq))
      .where(and(isBlocking, eq(links.to_seq, card.seq)));
    if (!waiters.length) return;
    const at = nowIso();
    await touch(
      waiters.map(({ card: { seq } }) => seq),
      at,
    );
    if (!isClosed({ status })) return;
    for (const { card: waiter } of waiters) {
      if (!UNFINISHED.includes(waiter.status) || waiter.type === NOTE) continue;
      const { seq } = waiter;
      const { open, total, last } = await blockersOf(seq);
      if (open) continue;
      const ev = last || at;
      const [told] = await orm
        .select({ id: card_log.id })
        .from(card_log)
        .where(
          and(
            eq(card_log.card_seq, seq),
            eq(card_log.via, UNBLOCK_LOG),
            gte(card_log.at, ev),
          ),
        )
        .limit(1);
      if (told) continue; // 這次解除已經通知過
      const key = keyOf(card);
      const several = total > 1;
      const notice: UnblockNotice = {
        seq,
        by: me.id,
        card: key,
        st: status,
        all: several,
        ev,
      };
      const [queued] = await orm
        .insert(app_settings)
        .values({ key: `${QUEUE}${seq}:${ev}`, value: JSON.stringify(notice) })
        .onConflictDoNothing()
        .returning();
      if (!queued) continue;
      await orm.insert(card_log).values({
        card_seq: seq,
        at: nowIso(), // 在讀完完成時間之後取，一定 ≥ ev
        by_id: me.id,
        via: UNBLOCK_LOG,
        text: `${status === "已封存" ? "封存了" : "完成了"}前置卡 ${key}${several ? "，前置卡都完成了" : ""}`,
      });
      await deliver(ctx, queued);
    }
  }
  /**
   * 送成功（或已送過、不用送了）才刪待送紀錄；失敗就留著，下次再送。
   * requestId 固定＝這次解除的代號，作者固定＝完成那張的人，重送不會變兩則
   */
  async function deliver(
    ctx: Scope,
    { key, value }: typeof app_settings.$inferSelect,
  ) {
    const notice = readNotice(value);
    const card = notice && (await cardBySeq(notice.seq));
    if (
      notice?.card &&
      card?.owner_id &&
      card.owner_id !== notice.by &&
      !isClosed(card)
    ) {
      const by = (await peopleMap(ctx, [notice.by])).get(notice.by);
      if (by && !(await send(ctx, by, card, card.owner_id, notice))) return;
    }
    await orm.delete(app_settings).where(eq(app_settings.key, key));
  }
  function readNotice(value: string): UnblockNotice | null {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  async function send(
    ctx: Scope,
    by: Person,
    card: Card,
    ownerId: string,
    { all, card: done, st, ev }: UnblockNotice,
  ) {
    const summary = all
      ? `前置卡都完成了（最後一張 ${done} ${st}），可以接著做。`
      : `等的 ${done} ${st}，可以接著做。`;
    const project = card.project ? `【${projectName(card.project)}】` : "";
    try {
      const { message } = await createMessage(ctx, by, {
        text: `[通知] ${project}${keyOf(card)} ${plainTitle(card.title)}：${summary}`.slice(
          0,
          1900,
        ),
        requestId:
          `cardev_${card.uid}_unblock${String(ev).replace(/\D/g, "")}`.slice(
            0,
            128,
          ),
        recipientIds: [ownerId],
        project: card.project,
      });
      await orm
        .insert(card_msgs)
        .values({ card_seq: card.seq, message_id: message.messageId })
        .onConflictDoNothing();
      return true;
    } catch (error) {
      // 已用同代號送過（卡片標題後來改了）
      if (error instanceof ApiError && error.code === "IDEMPOTENCY_CONFLICT")
        return true;
      console.error(
        "unblock notify failed:",
        error instanceof Error ? error.message : error,
      );
      return false;
    }
  }
  /** 補送之前沒送出去的 */
  async function retryNotices(ctx: Scope) {
    const queued = await orm
      .select()
      .from(app_settings)
      .where(
        and(gt(app_settings.key, QUEUE), lt(app_settings.key, "unblockq;")),
      )
      .orderBy(asc(app_settings.key))
      .limit(20);
    for (const row of queued) await deliver(ctx, row);
  }

  return {
    routes,
    linksOf,
    waitingOf,
    summaries,
    touch,
    statusChanged,
    retryNotices,
  };
}
