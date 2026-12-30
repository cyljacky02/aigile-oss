// 母卡與子卡：掛上、移出、整棵樹的摘要、結母卡時子卡跟著結案
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Db,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "./api.ts";
import * as cardState from "./card-state.js";
import { anyOf, type Orm } from "./db/client.ts";
import {
  card_flows,
  card_log,
  card_msgs,
  card_step_events,
  cards,
  messages,
  notifications,
} from "./db/schema.ts";

/** 舊資料可能有「已取消」 */
const CLOSED = ["已完成", "已封存", "已取消"];
const DONE = ["已完成", "已封存"];
/** 不能當母卡，也不能當子卡 */
const STANDALONE = ["決策", "人類紀錄"];
const CLOSED_WITH_PARENT = "母卡結案"; // card_log.via
const FLOW_STEP = "__flow__"; // card_step_events：不是某一步，是整個流程的事件

type Card = typeof cards.$inferSelect;
type Scope = Partial<RequestScope>;
/** 結母卡時人挑的子卡：choice＝一起結的（沒給就全部）；detach＝沒挑的移出這棵樹；flowOnly＝流程自動結案，只結流程走完的 */
interface CloseSelection {
  choice?: number[];
  detach?: boolean;
  flowOnly?: boolean;
}
/** 流程的「之後」設定；next、collection 是舊的寫法 */
interface Flow {
  next?: { join?: boolean; flowId?: string; title?: string };
  collection?: unknown;
  after?: { flowId: string; title?: string };
}
/** 舊流程的 next 換成 after */
export function parentFlow<Any extends Flow | null | undefined>(flow: Any) {
  if (!flow || (!flow.next && !flow.collection)) return flow;
  const { next, ...rest } = flow;
  delete rest.collection;
  if (!rest.after && next?.join && next.flowId)
    rest.after = {
      flowId: next.flowId,
      ...(next.title ? { title: next.title } : {}),
    };
  return rest;
}

interface Deps {
  orm: Orm;
  /** 只給 card-state.js 組好的 SQL 用：卡片狀態的寫入都從那裡來 */
  db: Db;
  readJson: ReadJson;
  /** 唯讀、密鑰、卡號：卡片的 API 都先過這關 */
  guard(c: Context<ApiEnv>): Promise<void>;
  nowIso(): string;
  projectsOf(person: Person): string[];
  assertWritable(me: Viewer, project: string | null): Promise<void>;
  invalidatePeople(): void;
  /** 重算卡片流程；by：誰的動作 */
  syncFlow(seq: number, ctx: Scope, known: null, by: Person): Promise<unknown>;
  /** 卡片的流程；pickParent：流程在等人選母卡 */
  workflowOf(
    card: Card,
    ctx: Scope,
    me: Person,
  ): Promise<{ flowV2?: { state?: { pickParent?: unknown } } } | null>;
  /** cards.js 的卡片共用函式，那一塊搬到 TypeScript 時一起整理 */
  tools: {
    keyOf(card: Pick<Card, "seq" | "project" | "proj_no">): string;
    personRef(people: People, id: string | null): object | null;
    /** 用卡號找；看不到的當成找不到 */
    load(id: string, me: Person): Promise<Card>;
  };
}

const conflict = (message: string) =>
  new ApiError(409, "CARD_PARENT_CONFLICT", message);
const isClosed = ({ status }: Pick<Card, "status">) => CLOSED.includes(status);
const sourceOf = (me: Person) => (me.kind === "human" ? "網頁" : "API");
const nextVersion = sql`${cards.version} + 1`;
/** 往上或往下整棵樹；Drizzle 沒有遞迴查詢，所以用 SQL。UNION 會去掉重複，就算資料繞圈也會停 */
const descendantsOf = ({ seq, project }: Pick<Card, "seq" | "project">) =>
  sql`${cards.seq} in (with recursive family(seq) as (
    select seq from cards where parent_seq = ${seq} and project = ${project}
    union select c.seq from cards c join family f on f.seq = c.parent_seq where c.project = ${project}
  ) select seq from family)`;
const withAncestors = (seq: number, project: string | null) =>
  sql`${cards.seq} in (with recursive family(seq) as (
    select seq from cards where seq = ${seq} and project = ${project}
    union select c.parent_seq from cards c join family f on f.seq = c.seq where c.parent_seq is not null and c.project = ${project}
  ) select seq from family)`;

export function cardParents({
  orm,
  db,
  readJson,
  guard,
  nowIso,
  projectsOf,
  assertWritable,
  invalidatePeople,
  syncFlow,
  workflowOf,
  tools: { keyOf, personRef, load },
}: Deps) {
  /** 可以有母卡或子卡的類型 */
  const accepted = (type: string) => !STANDALONE.includes(type);
  const ref = (
    card: Pick<Card, "seq" | "project" | "proj_no" | "title" | "status"> & {
      owner_id?: string | null;
    },
    people?: People,
  ) => ({
    cardId: keyOf(card),
    title: card.title,
    status: card.status,
    ...(people ? { owner: personRef(people, card.owner_id ?? null) } : {}),
  });
  const countsOf = (children: Card[]) => ({
    childCount: children.length,
    doneChildCount: children.filter(({ status }) => DONE.includes(status))
      .length,
  });
  /** 所有下層的卡：沒結案的在前，新的在前 */
  const descendants = (card: Pick<Card, "seq" | "project">) =>
    orm
      .select()
      .from(cards)
      .where(descendantsOf(card))
      .orderBy(
        sql`case when ${inArray(cards.status, CLOSED)} then 1 else 0 end`,
        sql`${cards.seq} desc`,
      );
  async function hasChildren({ seq }: Card) {
    const [child] = await orm
      .select({ seq: cards.seq })
      .from(cards)
      .where(eq(cards.parent_seq, seq))
      .limit(1);
    return !!child;
  }
  async function log(
    me: Person,
    at: string,
    entries: [seq: number, text: string][],
    via = sourceOf(me),
  ) {
    if (entries.length)
      await orm.insert(card_log).values(
        entries.map(([card_seq, text]) => ({
          card_seq,
          at,
          by_id: me.id,
          via,
          text,
        })),
      );
  }
  async function touch(seqs: number[], at: string) {
    await orm
      .update(cards)
      .set({ updated_at: at, version: nextVersion })
      .where(anyOf(cards.seq, seqs));
  }

  // ---------- 掛上、移出 ----------
  function assertCanAttach(
    card: Pick<Card, "project" | "type"> & Partial<Card>,
    parent: Card,
  ) {
    if (!accepted(card.type)) throw invalid("決策和人類紀錄不能設為子卡");
    if (!accepted(parent.type) || parent.project !== card.project)
      throw invalid("請選同專案的一般卡片當母卡");
    // 已完成的卡還是能掛（做完才決定上哪一版）；封存、取消的不再掛
    if (card.status === "已封存")
      throw conflict(`${keyOf(card as Card)} 已封存，不能設母卡`);
    if (card.status === "已取消")
      throw conflict(`${keyOf(card as Card)} 已取消，不能設母卡`);
    if (isClosed(parent))
      throw conflict(`母卡 ${keyOf(parent)} 已經結案，請選還沒結案的母卡`);
    if (card.seq === parent.seq)
      throw conflict("不能把自己或自己的下層卡設為母卡");
  }
  async function assertMember(me: Viewer, project: string | null) {
    if (!projectsOf(me).includes(project ?? ""))
      throw new ApiError(
        403,
        "PROJECT_FORBIDDEN",
        "只有專案成員可以更改子母卡",
      );
    await assertWritable(me, project);
  }
  function parentId(value: unknown) {
    if (value === null) return null;
    if (typeof value !== "string" || !value.trim())
      throw invalid("parent 要帶母卡卡號或 null");
    return value;
  }
  /** 開卡時要掛的母卡；沒帶是 null */
  async function newParent(
    me: Viewer,
    project: string,
    type: string,
    value: unknown,
  ) {
    const id = parentId(value ?? null);
    if (id === null) return null;
    await assertMember(me, project);
    const parent = await load(id, me);
    assertCanAttach({ project, type }, parent);
    return parent;
  }
  /** 開好的卡已經掛在母卡下：兩邊各記一筆 */
  async function added(me: Person, parent: Card, card: Card, at: string) {
    await log(me, at, [
      [card.seq, `加入母卡 ${keyOf(parent)}`],
      [parent.seq, "開立新子卡"],
    ]);
    await touch([parent.seq], at);
  }
  /** 換母卡；value＝null 是移出 */
  async function move(
    me: Viewer,
    card: Card,
    value: unknown,
    version?: unknown,
  ) {
    await assertMember(me, card.project);
    if (version !== undefined && version !== card.version)
      throw conflict("卡片剛被修改，請重新讀取");
    const id = parentId(value);
    const parent = id === null ? null : await load(id, me);
    const [old]: (Card | undefined)[] = card.parent_seq
      ? await orm.select().from(cards).where(eq(cards.seq, card.parent_seq))
      : [];
    const result = {
      previousParent: old ? ref(old) : null,
      parent: parent ? ref(parent) : null,
    };
    if ((parent?.seq ?? null) === card.parent_seq) return result;
    if (parent) {
      assertCanAttach(card, parent);
      const [circle] = await orm
        .select({ seq: cards.seq })
        .from(cards)
        .where(
          and(withAncestors(parent.seq, card.project), eq(cards.seq, card.seq)),
        );
      if (circle) throw conflict("不能把自己或自己的下層卡設為母卡");
    }
    const at = nowIso();
    const from = old && keyOf(old);
    await log(me, at, [
      [
        card.seq,
        parent
          ? `加入母卡 ${keyOf(parent)}${from ? `（原母卡 ${from}）` : ""}`
          : `移出母卡 ${from ?? "（已不在）"}`,
      ],
    ]);
    if (old) {
      await log(me, at, [[old.seq, `移出子卡 ${keyOf(card)}`]]);
      await touch([old.seq], at);
    }
    if (parent) {
      await log(me, at, [[parent.seq, `加入子卡 ${keyOf(card)}`]]);
      await touch([parent.seq], at);
      await parentPicked(card, me, at);
    }
    await orm
      .update(cards)
      .set({
        parent_seq: parent?.seq ?? null,
        updated_at: at,
        version: nextVersion,
      })
      .where(eq(cards.seq, card.seq));
    invalidatePeople();
    return result;
  }
  /** 流程在等人選母卡：選好了（或決定不選） */
  async function parentPicked({ seq }: Card, me: Person, at: string) {
    await orm.insert(card_step_events).values({
      card_seq: seq,
      step_id: FLOW_STEP,
      ev: "parentPicked",
      by_id: me.id,
      at,
    });
  }
  /** 收起「請選母卡」的提醒 */
  async function resolvePrompt({ seq }: Card) {
    const resolved = await orm
      .update(notifications)
      .set({ status: "acked", acked_at: nowIso() })
      .where(
        and(
          eq(notifications.status, "pending"),
          inArray(
            notifications.message_id,
            orm
              .select({ id: messages.id })
              .from(messages)
              .innerJoin(card_msgs, eq(card_msgs.message_id, messages.id))
              .where(
                and(
                  eq(card_msgs.card_seq, seq),
                  sql`starts_with(${messages.request_id}, ${`flow_parent_${seq}_`})`,
                ),
              ),
          ),
        ),
      )
      .returning({ id: notifications.id });
    if (resolved.length) invalidatePeople();
  }
  /** 換專案、改成不能有子母卡的類型之前 */
  async function rejectProjectMove(card: Card) {
    if (card.parent_seq || (await hasChildren(card)))
      throw conflict("請先解除子母卡關係，再移到別的專案");
  }

  // ---------- 讀 ----------
  /** 卡片內容裡的上層、直接子卡和所有下層 */
  async function detail(card: Card, people: People) {
    const above = new Map(
      (card.parent_seq
        ? await orm
            .select()
            .from(cards)
            .where(withAncestors(card.parent_seq, card.project))
        : []
      ).map((row) => [row.seq, row]),
    );
    const ancestors = [];
    let next = above.get(card.parent_seq ?? 0);
    while (next && next.seq !== card.seq) {
      ancestors.push(ref(next, people));
      above.delete(next.seq); // 資料繞圈時也會停
      next = above.get(next.parent_seq ?? 0);
    }
    const below = await descendants(card);
    const childrenOf = Map.groupBy(below, (row) => row.parent_seq);
    const keys = new Map([card, ...below].map((row) => [row.seq, keyOf(row)]));
    const show = (row: Card) => ({
      ...ref(row, people),
      ...countsOf(childrenOf.get(row.seq) ?? []),
      parentId: keys.get(row.parent_seq ?? 0),
    });
    const children = childrenOf.get(card.seq) ?? [];
    return {
      parent: ancestors[0] ?? null,
      ancestors: ancestors.reverse(),
      ...countsOf(children),
      children: children.map(show),
      descendants: below.map(show),
    };
  }
  /** 清單裡每張卡的母卡和子卡數 */
  async function summaries(list: Card[]) {
    if (!list.length) return new Map<number, object>();
    const parentSeqs = [
      ...new Set(list.flatMap(({ parent_seq }) => parent_seq || [])),
    ];
    const parents = new Map(
      (parentSeqs.length
        ? await orm.select().from(cards).where(anyOf(cards.seq, parentSeqs))
        : []
      ).map((card) => [card.seq, ref(card)]),
    );
    const totals = new Map(
      (
        await orm
          .select({
            parent: cards.parent_seq,
            childCount: count(),
            doneChildCount: count(
              sql`case when ${inArray(cards.status, DONE)} then 1 end`,
            ),
          })
          .from(cards)
          .where(
            anyOf(
              cards.parent_seq,
              list.map(({ seq }) => seq),
            ),
          )
          .groupBy(cards.parent_seq)
      ).map(({ parent, ...counts }) => [parent, counts]),
    );
    return new Map<number, object>(
      list.map(({ seq, parent_seq }) => {
        const parent = parents.get(parent_seq ?? 0);
        return [seq, { ...(parent ? { parent } : {}), ...totals.get(seq) }];
      }),
    );
  }

  // ---------- 結母卡 ----------
  /** 讀人挑的子卡；沒帶就是全部一起結 */
  async function closeSelection(
    me: Person,
    card: Card,
    body: Record<string, unknown> = {},
  ): Promise<CloseSelection> {
    const { closeChildren, detachUnchecked } = body;
    if (closeChildren === undefined && detachUnchecked === undefined) return {};
    if (me.kind !== "human")
      throw invalid("AI 結母卡會同時結全部子卡，請先移出要保留的卡");
    if (
      !Array.isArray(closeChildren) ||
      !closeChildren.every((id) => typeof id === "string")
    )
      throw invalid("closeChildren 要帶卡號清單");
    if (detachUnchecked !== undefined && typeof detachUnchecked !== "boolean")
      throw invalid("detachUnchecked 要帶布林值");
    const current = new Map(
      (await descendants(card)).map((row) => [keyOf(row), row.seq]),
    );
    const wanted = new Set<string>(closeChildren);
    const choice = [...wanted].flatMap((id) => current.get(id) ?? []);
    if (choice.length !== wanted.size)
      throw conflict("子卡清單已變，請重新確認");
    return { choice, detach: detachUnchecked !== false };
  }
  const closedBecauseOf = (card: Card) => `隨母卡 ${keyOf(card)} 結案`;
  /** 這些卡裡套了流程的；done：只要流程走完的 */
  async function inFlow(seqs: number[], { done = false } = {}) {
    const rows = await orm
      .select({ seq: card_flows.card_seq })
      .from(card_flows)
      .where(
        and(
          anyOf(card_flows.card_seq, seqs),
          ne(card_flows.flow_id, ""),
          done ? sql`${card_flows.state}::json ->> 'kind' = 'done'` : undefined,
        ),
      );
    return new Set(rows.map(({ seq }) => seq));
  }
  /** 母卡已經結案：下層還沒結案的跟著結。回傳這次結掉的卡 */
  async function closeAttached(
    me: Person,
    card: Card,
    { choice, detach, flowOnly }: CloseSelection = {},
  ): Promise<Card[]> {
    if (!(await hasChildren(card))) return [];
    const at = nowIso();
    const open = (await descendants(card)).filter((row) => !isClosed(row));
    const seqsOf = (rows: Card[]) => rows.map(({ seq }) => seq);
    const finished = flowOnly
      ? await inFlow(seqsOf(open), { done: true })
      : null;
    const picked = open.filter(
      ({ seq }) =>
        (!finished || finished.has(seq)) && (!choice || choice.includes(seq)),
    );
    const left = open.filter((row) => !picked.includes(row));
    const closing = seqsOf(picked);
    const reason = closedBecauseOf(card);
    if (closing.length) {
      await log(
        me,
        at,
        closing.map((seq) => [seq, reason]),
        CLOSED_WITH_PARENT,
      );
      if (!flowOnly) {
        const flows = await inFlow(closing);
        if (flows.size)
          await orm.insert(card_step_events).values(
            [...flows].map((card_seq) => ({
              card_seq,
              step_id: FLOW_STEP,
              ev: "manualStatus",
              value: JSON.stringify({ status: "已完成", parent: keyOf(card) }),
              reason,
              by_id: me.id,
              at,
            })),
          );
      }
      const [text, args] = cardState.transition(null, "已完成", null, {
        at,
        set: {
          done_by: me.id,
          done_at: at,
          verified_by: me.id,
          verified_at: at,
        },
        where: ["seq = ANY(?)", [closing]],
      }).update;
      await db.run(text, ...args);
    }
    if (detach && left.length) {
      await log(
        me,
        at,
        left.map(({ seq }) => [seq, `母卡 ${keyOf(card)} 結案時移出`]),
      );
      await orm
        .update(cards)
        .set({ parent_seq: null, updated_at: at, version: nextVersion })
        .where(anyOf(cards.seq, seqsOf(left)));
    }
    if (flowOnly) await logKept(card, left, at);
    return closing.length
      ? orm
          .select()
          .from(cards)
          .where(anyOf(cards.seq, closing))
          .orderBy(asc(cards.seq))
      : [];
  }
  /** 流程自動結母卡：流程還沒走完的子卡留著，記下是哪幾張 */
  async function logKept(card: Card, kept: Card[], at: string) {
    const keys = kept.sort((a, b) => a.seq - b.seq).map(keyOf);
    for (let i = 0; i < keys.length; i += 20)
      await orm.insert(card_log).values({
        card_seq: card.seq,
        at,
        by_id: "system",
        via: "系統",
        text: `流程自動結案時保留未結案子卡：${keys.slice(i, i + 20).join("、")}`,
      });
  }
  /** 隨這張母卡結案的子卡 */
  async function closedOn(card: Card) {
    if (!card.done_at) return [];
    const rows = await orm
      .select({ card: cards })
      .from(cards)
      .innerJoin(
        card_log,
        and(eq(card_log.card_seq, cards.seq), eq(card_log.at, cards.done_at)),
      )
      .where(
        and(
          eq(cards.project, card.project ?? ""),
          eq(cards.status, "已完成"),
          sql`${cards.done_at} >= ${card.done_at}`,
          eq(card_log.via, CLOSED_WITH_PARENT),
          eq(card_log.text, closedBecauseOf(card)),
        ),
      )
      .orderBy(asc(cards.seq));
    return rows.map((row) => keyOf(row.card));
  }

  const routes = new Hono<ApiEnv>()
    // 逐張處理，部分失敗不中斷
    .post("/api/cards/batch-parent", async (c) => {
      await guard(c);
      const me = c.get("me");
      const body = await readJson(c.req.raw);
      const list: unknown = body.cards;
      if (!Array.isArray(list) || !list.length || list.length > 50)
        throw invalid("每次請選 1 到 50 張卡");
      const results = [];
      for (const entry of list) {
        const { id, version }: { id?: unknown; version?: unknown } =
          entry || {};
        try {
          if (
            typeof id !== "string" ||
            (version !== undefined && !Number.isInteger(version))
          )
            throw invalid("請帶卡號和有效的版本");
          const card = await load(id, me);
          const family = await move(me, card, body.parent, version);
          if (family.parent) {
            await syncFlow(card.seq, c.get("ctx"), null, me);
            await resolvePrompt(card);
          }
          results.push({ id, ok: true, ...family });
        } catch (error) {
          results.push({
            id,
            ok: false,
            error: error instanceof ApiError ? error.code : "ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return c.json({ results });
    })
    // 流程請人選母卡，決定不選
    .post("/api/cards/:id/parent-prompt", async (c) => {
      await guard(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const card = await load(c.req.param("id"), me);
      if (!projectsOf(me).includes(card.project ?? ""))
        throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
      await assertWritable(me, card.project);
      const workflow = await workflowOf(card, ctx, me);
      if (workflow?.flowV2?.state?.pickParent) {
        await parentPicked(card, me, nowIso());
        await syncFlow(card.seq, ctx, null, me);
      }
      await resolvePrompt(card);
      return c.json({ cardId: keyOf(card), pickParent: false });
    });

  return {
    routes,
    accepted,
    ref,
    descendants,
    newParent,
    added,
    move,
    resolvePrompt,
    rejectProjectMove,
    detail,
    summaries,
    closeSelection,
    closeAttached,
    closedOn,
  };
}
