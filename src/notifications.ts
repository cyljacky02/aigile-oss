// 通知：列出、數幾則、確認、太久沒處理的自動確認。產生通知在發訊息那邊
import {
  and,
  asc,
  desc,
  eq,
  exists,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  ne,
  notIlike,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import {
  invalid,
  onlyParams,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "./api.ts";
import type { Card } from "./card-view.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { anyOf, fromText, type Orm } from "./db/client.ts";
import {
  app_settings,
  card_msgs,
  cards,
  dms,
  human_intro_notices,
  human_intro_profile_notices,
  messages,
  notifications,
  participants,
  pending_response_messages,
  projects,
} from "./db/schema.ts";
import type { forceStop } from "./force-stop.ts";
import { askOf, byPlatform, needsWake } from "./message-rules.ts";
import { legacyApprovalOwner, messageResponseItem } from "./response-items.js";

const MAX_ACK = 100;
const WAKE_BATCH = 200;
const PREVIEW = 100;
const DAY_MS = 86400_000;
/** 人的通知放這麼多天就自動確認 */
const AUTO_ACK_DAYS = 7;
/** AI 的全體廣播：沒上線也不要一直累積。指名、私訊、回覆不動 */
const AUTO_ACK_AI_BROADCAST_DAYS = 3;
/** notifications.reasons：這幾種的內容不在 messages */
const DM = '["dm"]';
const PROFILE = '["profileIntro"]';
const ONLY_REPLY = '["reply"]';
const TO_ALL = '["all"]';

/** 人一次發給名下所有 AI（網頁 @ 選單）。提示放在通知裡，不動訊息內文 */
const TO_ALL_MINE = /@(我的所有 AI|All my AIs)(?![A-Za-z])/;
const TO_ALL_MINE_HINT =
  "這則是所屬人類一次發給名下所有 AI。只是問狀況，就用 [進度] 回這則、一句話；有交代事情，照內容做自己負責的那部分，不是你的就回一句。不 @ 別的 AI、不重跑無關的工作。這則不能當 commit、push、資料庫遷移、部署的同意。";
/** 流程的提醒要收件人做什麼；照平台寫的句子判斷 */
const FLOW_ACTIONS: [pattern: RegExp, action: string][] = [
  [/輪到你選/, "choose"],
  [/輪到你點頭/, "approve"],
  [/輪到你做|輪到你勾檢查項目|打開這張卡勾/, "do"],
  [/收件整理好了|需求整理成幾點了/, "draft"],
];

type Notification = typeof notifications.$inferSelect;
type Message = typeof messages.$inferSelect;
type Scope = Partial<RequestScope>;
/** 通知指到的內容：群組訊息、私訊，或別人更新了你的介紹 */
type Source = Pick<Message, "id" | "author_id" | "text"> &
  Partial<Message> & { dm?: { aiId: string } };
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  parseLimit(url: { searchParams: URLSearchParams }): number;
  workspaceOf(person: Person): string;
  /** needed：剛加入、可能還不在快取的成員 */
  peopleMap(ctx: Scope, needed?: string[]): Promise<People>;
  /** 專案卡號；沒有是 null */
  cardKey(card: Pick<Card, "project" | "proj_no">): string | null;
  /** 看得到的訊息：SQL 條件，表的別名是 as */
  messageScope(
    me: Person,
    as: string,
  ): Promise<{ sql: string; args: unknown[] }>;
  forceStop: Pick<ReturnType<typeof forceStop>, "get" | "beat">;
  /** 各專案核准規則的版本 */
  approvalRuleVersions(me: Person): Promise<object>;
  /** AI 的工作記憶；還沒有是 null */
  readState(
    id: string,
  ): Promise<{ state: { messagesCursor?: string } | null } | null>;
  writeState(id: string, state: string, at: string): Promise<unknown>;
  invalidateTeam(): void;
  /** 清掉待處理數的快取 */
  forgetPending(): void;
}

const isPending = eq(notifications.status, "pending");
const rowid = sql`${notifications}.rowid`;
const order = (newestFirst: boolean) => {
  const direction = newestFirst ? desc : asc;
  return [direction(notifications.created_at), direction(rowid)];
};
function flowActionOf(source: Source) {
  if (source.dm || !byPlatform(source)) return {};
  const [, action] =
    FLOW_ACTIONS.find(([pattern]) => pattern.test(source.text)) ?? [];
  if (!action) return {};
  const step = /^\[通知\]\s*(?:[A-Z]{2,5}-\d+)\s*「([^」]+)」/.exec(
    source.text,
  )?.[1];
  return { flowAction: action, ...(step ? { flowStep: step } : {}) };
}
function senderOf(source: Source, author?: Person) {
  if (author)
    return {
      participantId: author.id,
      name: byPlatform(source)
        ? `平台（${author.name} 的操作觸發）`
        : author.name,
      role: author.role,
      shortCode: author.code,
      ...(byPlatform(source) ? { byPlatform: true } : {}),
    };
  // 平台的私訊沒有寄件的成員，給那段對話的 AI，「打開私訊」才開得到
  return source.author_id === "system"
    ? {
        participantId: source.dm?.aiId || source.author_id,
        name: "平台通知",
        role: "系統",
        shortCode: null,
        system: true,
      }
    : {
        participantId: source.author_id,
        name: "?",
        role: null,
        shortCode: null,
      };
}

export function notificationCenter({
  orm,
  readJson,
  nowIso,
  parseLimit,
  workspaceOf,
  peopleMap,
  cardKey,
  messageScope,
  forceStop,
  approvalRuleVersions,
  readState,
  writeState,
  invalidateTeam,
  forgetPending,
}: Deps) {
  // ---------- 條件 ----------
  /** 自己的、看得到內容的通知 */
  async function mine(me: Person) {
    const m = alias(messages, "m");
    const scope = await messageScope(me, "m");
    const workspace = workspaceOf(me);
    return and(
      eq(notifications.recipient_id, me.id),
      or(
        workspace === "default"
          ? eq(notifications.reasons, PROFILE)
          : undefined,
        and(
          eq(notifications.reasons, DM),
          exists(
            orm
              .select({ id: dms.id })
              .from(dms)
              .innerJoin(participants, eq(participants.id, dms.ai_id))
              .where(
                and(
                  eq(dms.id, notifications.message_id),
                  eq(participants.workspace_id, workspace),
                ),
              ),
          ),
        ),
        exists(
          orm
            .select({ id: m.id })
            .from(m)
            .where(
              and(
                eq(m.id, notifications.message_id),
                fromText(scope.sql, scope.args),
              ),
            ),
        ),
      ),
    );
  }
  /** 可能要叫醒的：先用 SQL 去掉大部分，最後還是照 needsWake 判斷 */
  const mayWake = (me: Person) =>
    or(
      eq(notifications.reasons, DM),
      exists(
        orm
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.id, notifications.message_id),
              or(
                ilike(messages.reply_from, `%"${me.id}"%`),
                and(
                  isNull(messages.reply_from),
                  ne(notifications.reasons, ONLY_REPLY),
                  ...["[接單]", "[完成]", "[進度]"].map((tag) =>
                    notIlike(messages.text, `${tag}%`),
                  ),
                ),
              ),
            ),
          ),
      ),
    );
  /** 排在這一則後面的 */
  const after = (id: string | null, newestFirst: boolean) =>
    id === null
      ? undefined
      : sql`(${notifications.created_at}, ${rowid}) ${sql.raw(newestFirst ? "<" : ">")} (select created_at, rowid from notifications where id = ${id})`;
  const read = (
    limit: number,
    newestFirst: boolean,
    ...conditions: (SQL | undefined)[]
  ) =>
    orm
      .select()
      .from(notifications)
      .where(and(...conditions))
      .orderBy(...order(newestFirst))
      .limit(limit);

  // ---------- 內容 ----------
  /** 這些訊息關聯的卡號 */
  async function cardLinks(messageIds: string[]) {
    const rows = messageIds.length
      ? await orm
          .select({
            id: card_msgs.message_id,
            project: cards.project,
            proj_no: cards.proj_no,
          })
          .from(card_msgs)
          .innerJoin(cards, eq(cards.seq, card_msgs.card_seq))
          .where(anyOf(card_msgs.message_id, messageIds))
          .orderBy(asc(cards.seq))
      : [];
    const links = new Map<string, string[]>();
    for (const { id, ...card } of rows) {
      const key = cardKey(card);
      if (key) links.set(id, [...(links.get(id) ?? []), key]);
    }
    return links;
  }
  async function readSources(rows: Notification[]) {
    const idsOf = (list: Notification[]) =>
      list.map(({ message_id }) => message_id);
    const dmIds = idsOf(rows.filter(({ reasons }) => reasons === DM));
    const profiles = rows.filter(({ reasons }) => reasons === PROFILE);
    const posted = await orm
      .select()
      .from(messages)
      .where(
        anyOf(messages.id, idsOf(rows.filter(({ reasons }) => reasons !== DM))),
      );
    const authors = profiles.length
      ? await orm
          .select({
            id: notifications.message_id,
            author_id: human_intro_profile_notices.author_id,
          })
          .from(human_intro_profile_notices)
          .innerJoin(
            notifications,
            eq(notifications.id, human_intro_profile_notices.notification_id),
          )
          .where(
            anyOf(
              notifications.id,
              profiles.map(({ id }) => id),
            ),
          )
      : [];
    const direct = dmIds.length
      ? await orm.select().from(dms).where(anyOf(dms.id, dmIds))
      : [];
    return new Map<string, Source>(
      [
        ...posted,
        ...authors.map((row) => ({ ...row, text: "[通知] 已更新你的介紹" })),
        ...direct.map(({ id, from_id, ai_id, project, text }) => ({
          id,
          author_id: from_id,
          project,
          text,
          dm: { aiId: ai_id },
        })),
      ].map((source) => [source.id, source]),
    );
  }
  /** 介紹被改的通知附上改成什麼 */
  async function readRoleChanges(rows: Notification[]) {
    const ids = rows
      .filter(({ reasons }) => reasons.includes('"memberRole"'))
      .map(({ message_id }) => message_id);
    const changes = ids.length
      ? await orm
          .select()
          .from(human_intro_notices)
          .where(anyOf(human_intro_notices.message_id, ids))
      : [];
    return new Map(
      changes.map((row) => [
        row.message_id,
        { role: row.new_role, responsibility: row.new_responsibility },
      ]),
    );
  }
  /** 還在等收件人回覆的通知 */
  async function readWaiting(ids: string[]) {
    const { notification_id } = pending_response_messages;
    const rows = ids.length
      ? await orm
          .select({ id: notification_id })
          .from(pending_response_messages)
          .where(anyOf(notification_id, ids))
      : [];
    return new Set(rows.map(({ id }) => id));
  }
  /** 對外格式；訊息已經刪掉的不回 */
  async function views(ctx: Scope, rows: Notification[]) {
    if (!rows.length) return [];
    const changes = await readRoleChanges(rows);
    const sources = await readSources(rows);
    const list = [...sources.values()];
    const links = await cardLinks(
      list.filter(({ dm }) => !dm).map(({ id }) => id),
    );
    const waiting = await readWaiting(
      rows
        .filter(
          ({ status, message_id }) =>
            status === "pending" && sources.get(message_id)?.reply_from,
        )
        .map(({ id }) => id),
    );
    const people = await peopleMap(
      ctx,
      list.map(({ author_id }) => author_id).filter((id) => id !== "system"), // 平台不是成員，別為它重讀成員表
    );
    return rows.flatMap((row) => {
      const source = sources.get(row.message_id);
      if (!source || source.deleted_at) return [];
      const { text, dm } = source;
      const cardIds = links.get(source.id);
      const change = changes.get(source.id);
      const author =
        source.author_id === "system"
          ? undefined
          : people.get(source.author_id);
      const isOpen = row.status === "pending";
      const reasons = JSON.parse(row.reasons) as string[];
      // true 要你回覆、false 只是知會、null 沒標
      let ask: boolean | null = null;
      if (source.reply_from)
        ask = isOpen
          ? waiting.has(row.id)
          : !!askOf(source)?.has(row.recipient_id);
      const isToAllMine =
        !dm &&
        ask &&
        author?.kind === "human" &&
        people.get(row.recipient_id)?.owner_id === author.id &&
        TO_ALL_MINE.test(text);
      return [
        {
          notificationId: row.id,
          ...(change ? { memberRoleChange: change } : {}),
          reasons,
          messageId: row.message_id,
          replyToMessageId: dm ? null : source.reply_to,
          project: source.project || null,
          ...(cardIds ? { cardIds } : {}),
          ...flowActionOf(source),
          ask,
          ...(ask && isOpen
            ? {
                responseItem: messageResponseItem(
                  source,
                  [row.recipient_id],
                  cardIds,
                  legacyApprovalOwner(source, author),
                ),
              }
            : {}),
          wake: needsWake(ask, reasons, text, !!dm),
          ...(dm ? { dm: true } : {}), // 用 GET /api/dm 讀，GET /api/messages/:id 讀不到
          sender: senderOf(source, author),
          ...(isToAllMine ? { hint: TO_ALL_MINE_HINT } : {}),
          preview: text.length > PREVIEW ? `${text.slice(0, PREVIEW)}…` : text,
          createdAt: row.created_at,
          confirmedAt: row.acked_at,
        },
      ];
    });
  }
  type View = Awaited<ReturnType<typeof views>>[number];

  // ---------- 列出 ----------
  /** 看不到內容的通知順手確認掉。備份匯入中不動：訊息可能只是還沒進來 */
  async function ackOrphans(rows: Notification[], shown: View[]) {
    const seen = new Set(shown.map((view) => view.notificationId));
    const ids = rows.map(({ id }) => id).filter((id) => !seen.has(id));
    if (!ids.length) return;
    if (await orm.$count(app_settings, eq(app_settings.key, "restore_state")))
      return;
    await orm
      .update(notifications)
      .set({ status: "acked", acked_at: nowIso() })
      .where(and(anyOf(notifications.id, ids), isPending));
  }
  /** 要叫醒的通知，找到 max 則或全部看完為止。分批讀：大量知會不會擋住後面派工的 */
  async function findWaking(
    ctx: Scope,
    me: Person,
    scope: SQL | undefined,
    {
      max: wanted = Infinity,
      newestFirst = false,
      afterId = null,
    }: { max?: number; newestFirst?: boolean; afterId?: string | null } = {},
  ) {
    const found: View[] = [];
    const loaded: Notification[] = [];
    const shown: View[] = [];
    let cursor = afterId;
    let isDone = false;
    while (found.length < wanted && !isDone) {
      const size = Math.min(WAKE_BATCH, Math.max(wanted - found.length, 50));
      const rows = await read(
        size,
        newestFirst,
        scope,
        isPending,
        mayWake(me),
        after(cursor, newestFirst),
      );
      const page = await views(ctx, rows);
      loaded.push(...rows);
      shown.push(...page);
      found.push(...page.filter(({ wake }) => wake));
      isDone = rows.length < size;
      cursor = rows.at(-1)?.id ?? cursor;
    }
    return {
      items: found.slice(0, wanted),
      isDone,
      cleanUp: () => ackOrphans(loaded, shown),
    };
  }
  async function list(ctx: Scope, me: Person, query: URLSearchParams) {
    const status = query.get("status") || "pending";
    if (!["pending", "confirmed"].includes(status))
      throw invalid("status 需為 pending 或 confirmed");
    const isOpen = status === "pending";
    const limit = parseLimit({ searchParams: query });
    const scope = await mine(me);
    const newestFirst = !isOpen || query.get("order") === "desc"; // 預設由舊到新，AI 依序處理
    const afterId = query.get("afterId") || null;
    if (
      afterId &&
      !(await orm.$count(
        notifications,
        and(eq(notifications.id, afterId), scope),
      ))
    )
      throw invalid("afterId 不存在");
    let items: View[];
    let hasMore: boolean;
    if (isOpen && query.get("wake") === "1") {
      const found = await findWaking(ctx, me, scope, {
        max: limit + 1,
        newestFirst,
        afterId,
      });
      await found.cleanUp();
      items = found.items.slice(0, limit);
      hasMore = found.items.length > limit || !found.isDone;
    } else {
      const rows = await read(
        limit + 1,
        newestFirst,
        scope,
        eq(notifications.status, isOpen ? "pending" : "acked"),
        after(afterId, newestFirst),
      );
      const page = rows.slice(0, limit);
      hasMore = rows.length > limit;
      items = await views(ctx, page);
      if (isOpen) await ackOrphans(page, items);
    }
    // 還有更多時附總數，畫面寫「還有幾則」
    return {
      items,
      hasMore,
      ...(hasMore && isOpen
        ? { total: await orm.$count(notifications, and(scope, isPending)) }
        : {}),
    };
  }
  /** 等這個人回覆的通知（收件匣） */
  async function waitingForReply(ctx: Scope, me: Person) {
    const rows = await orm
      .select()
      .from(notifications)
      .where(
        and(
          await mine(me),
          isPending,
          exists(
            orm
              .select({ id: pending_response_messages.notification_id })
              .from(pending_response_messages)
              .where(
                eq(pending_response_messages.notification_id, notifications.id),
              ),
          ),
        ),
      );
    return views(ctx, rows);
  }

  // ---------- 確認 ----------
  /**
   * 確認的同時把 AI 工作記憶裡的 messagesCursor 往前推，不用另外寫一次記憶。
   * 有帶 cursor 就推到那裡，沒帶就推到確認的通知裡最新那則；只往前，不超過最新的訊息
   */
  async function advanceCursor(me: Person, acked: string[], cursor: unknown) {
    const newest = max(messages.seq);
    let target: number | null = null;
    if (cursor) target = decodeCursor(cursor);
    else if (acked.length) {
      const [row] = await orm
        .select({ seq: newest })
        .from(notifications)
        .innerJoin(messages, eq(messages.id, notifications.message_id))
        .where(
          and(anyOf(notifications.id, acked), ne(notifications.reasons, DM)),
        );
      target = row.seq;
    }
    if (!target) return null;
    const [latest] = await orm.select({ seq: newest }).from(messages);
    const seq = Math.min(target, latest.seq ?? 0);
    const state = (await readState(me.id))?.state;
    if (!state) return null; // 沒有工作記憶就不建：有的話，接入設定會變成「重新接上」
    const { messagesCursor } = state;
    if (messagesCursor && seq <= seqOf(messagesCursor)) return messagesCursor;
    const next = encodeCursor(seq);
    await writeState(
      me.id,
      JSON.stringify({ ...state, messagesCursor: next }),
      nowIso(),
    );
    invalidateTeam();
    return next;
  }
  /** 存著的游標；壞掉就當成從頭 */
  function seqOf(cursor: string) {
    try {
      return decodeCursor(cursor);
    } catch {
      return 0;
    }
  }
  async function ack(me: Person, body: Record<string, unknown>) {
    const { cursor } = body;
    const raw: unknown = body.notificationIds ?? [];
    const hasCursor = cursor !== undefined && cursor !== null && cursor !== "";
    if (
      !Array.isArray(raw) ||
      raw.length > MAX_ACK ||
      raw.some((id) => typeof id !== "string")
    )
      throw invalid("notificationIds 需為最多 100 筆字串陣列（notif_ 開頭）");
    const ids = [...new Set(raw as string[])];
    if (!ids.length && !hasCursor)
      throw invalid(
        "notificationIds 和 cursor 至少帶一個：有處理完的通知就帶 notificationIds（notif_ 開頭）；沒有通知只要存游標，就只帶 cursor＝aigile_inbox 回的 nextCursor",
      );
    if (hasCursor) {
      if (typeof cursor !== "string")
        throw invalid("cursor 需為 inbox 回的 nextCursor 字串");
      decodeCursor(cursor); // 先驗，錯了整個不確認
    }
    const confirmed = ids.length
      ? await orm
          .select({ id: notifications.id })
          .from(notifications)
          .where(and(anyOf(notifications.id, ids), await mine(me)))
      : [];
    const confirmedIds = confirmed.map(({ id }) => id);
    if (confirmedIds.length)
      await orm
        .update(notifications)
        .set({
          status: "acked",
          acked_at: sql`coalesce(${notifications.acked_at}, ${nowIso()})`,
        })
        .where(
          and(
            anyOf(notifications.id, ids),
            eq(notifications.recipient_id, me.id),
          ),
        );
    const messagesCursor =
      me.kind === "ai" && (confirmedIds.length || hasCursor)
        ? await advanceCursor(me, confirmedIds, cursor)
        : null;
    return { confirmedIds, ...(messagesCursor ? { messagesCursor } : {}) };
  }
  /** 排程：已停用或離開的人的通知，和放太久的，都自動確認。回傳幾則 */
  async function ackStale() {
    const peopleWhere = (condition: SQL) =>
      inArray(
        notifications.recipient_id,
        orm.select({ id: participants.id }).from(participants).where(condition),
      );
    const olderThan = (days: number) =>
      lt(
        notifications.created_at,
        new Date(Date.now() - days * DAY_MS).toISOString(),
      );
    const inOtherWorkspaces = orm
      .select({ id: messages.id })
      .from(messages)
      .innerJoin(projects, eq(projects.id, messages.project))
      .where(ne(projects.workspace_id, "default"));
    const stale = await orm
      .update(notifications)
      .set({ status: "acked", acked_at: nowIso() })
      .where(
        and(
          isPending,
          or(
            peopleWhere(ne(participants.status, "active")),
            and(
              peopleWhere(isNotNull(participants.workspace_removed_at)),
              notInArray(notifications.message_id, inOtherWorkspaces),
            ),
            and(
              olderThan(AUTO_ACK_DAYS),
              peopleWhere(eq(participants.kind, "human")),
            ),
            and(
              olderThan(AUTO_ACK_AI_BROADCAST_DAYS),
              eq(notifications.reasons, TO_ALL),
              peopleWhere(eq(participants.kind, "ai")),
            ),
          ),
        ),
      )
      .returning({ id: notifications.id });
    if (stale.length) {
      forgetPending();
      invalidateTeam();
    }
    return stale.length;
  }

  const routes = new Hono<ApiEnv>()
    // brief：MCP 和規格會帶，收下但沒有作用。wake=1：只列要叫醒的
    .get("/api/notifications", async (c) => {
      const url = new URL(c.req.url);
      onlyParams(
        url,
        ["status", "limit", "order", "brief", "wake", "afterId"],
        "GET /api/notifications",
      );
      return c.json(await list(c.get("ctx"), c.get("me"), url.searchParams));
    })
    .get("/api/notifications/count", async (c) => {
      const me = c.get("me");
      const url = new URL(c.req.url);
      onlyParams(url, ["wake"], "GET /api/notifications/count");
      const { headers } = c.req.raw;
      if (me.kind === "ai") {
        // 強制停止中回 0 則加 stop：舊版接入程式不會叫醒，新版看到 stop 就自己結束
        let stop = await forceStop.get(me.id);
        const source = headers.get("x-aigile-source") ?? "";
        if (stop?.on && ["watcher", "wait"].includes(source))
          stop = await forceStop.beat(me.id, stop);
        if (stop?.on)
          return c.json({
            pending: 0,
            wake: 0,
            stop: {
              at: stop.at ? new Date(stop.at).toISOString() : null,
              by: stop.byName || "",
            },
          });
      }
      const rules =
        me.kind === "ai" && headers.get("X-Aigile-Approval-Rules") === "1"
          ? { approvalRuleVersions: await approvalRuleVersions(me) }
          : {};
      const scope = await mine(me);
      const pending = await orm.$count(notifications, and(scope, isPending));
      if (url.searchParams.get("wake") !== "1")
        return c.json({ pending, ...rules });
      const { items } = pending
        ? await findWaking(c.get("ctx"), me, scope)
        : { items: [] };
      return c.json({ pending, wake: items.length, ...rules });
    })
    .post("/api/notifications/ack", async (c) =>
      c.json(await ack(c.get("me"), await readJson(c.req.raw))),
    );
  return { routes, list, waitingForReply, cardLinks, ackStale };
}
