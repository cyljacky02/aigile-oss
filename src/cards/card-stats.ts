// 專案的時程（甘特圖）和概觀數字
import { and, asc, eq, gte, ilike, inArray, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { versionTitle } from "./card-releases.ts";
import { DECISION, NOTE, type Card, type CardViews } from "./card-view.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  card_flows,
  card_log,
  card_steps,
  cards,
  projects,
} from "../db/schema.ts";

const DAY_MS = 86400_000;
const MAX_DAYS = 31;
const STATUS = "待整理|待處理|進行中|待確認|受阻|已完成|已封存";
const STATUS_CHANGE = new RegExp(`^狀態 (${STATUS}) → (${STATUS})(?:$|[（，])`);

interface Deps {
  orm: Orm;
  peopleMap(ctx: Partial<RequestScope>): Promise<People>;
  projectsOf(person: Person): string[];
  /** 專案不存在或看不到就丟錯 */
  projectsIn(project: string, me: Person): string[] | null;
  workspaceOf(person: Person): string;
  views: CardViews;
}

function readJson(raw: string | null | undefined): {
  steps?: { id: string; action: string }[];
  column?: string;
} {
  try {
    return JSON.parse(raw ?? "") || {};
  } catch {
    return {};
  }
}

export function cardStats({
  orm,
  peopleMap,
  projectsOf,
  projectsIn,
  workspaceOf,
  views,
}: Deps) {
  /** 畫在時程上的卡，和它們的狀態變化、流程做到哪 */
  async function readTimeline(
    me: Person,
    project: string,
    from: number,
    to: number,
  ) {
    const rows = await orm
      .select({ card: cards })
      .from(cards)
      .innerJoin(projects, eq(projects.id, cards.project))
      .where(
        and(
          eq(cards.project, project),
          eq(projects.workspace_id, workspaceOf(me)),
          isNull(projects.deleted_at),
          inArray(cards.type, ["工作", "阻塞", DECISION]),
        ),
      )
      .orderBy(asc(cards.created_at), asc(cards.seq));
    const all = new Map(rows.map(({ card }) => [card.seq, card]));
    const parents = new Set(
      [...all.values()].flatMap(({ parent_seq }) =>
        parent_seq && all.has(parent_seq) ? [parent_seq] : [],
      ),
    );
    // 範圍外的只回基本資料，不讀紀錄和流程。有親屬的一起畫，才看得出整棵樹
    const isDrawn = (card: Card) =>
      card.is_release ||
      (Date.parse(card.created_at) < to &&
        (!card.done_at ||
          Date.parse(card.done_at) >= from ||
          parents.has(card.seq) ||
          all.has(card.parent_seq ?? 0)));
    const drawn = [...all.values()].filter(isDrawn).map(({ seq }) => seq);
    const [changes, steps, flows] = await Promise.all([
      orm
        .select()
        .from(card_log)
        .where(
          and(
            anyOf(card_log.card_seq, drawn),
            inArray(card_log.via, ["系統", "網頁", "API"]),
            ilike(card_log.text, "狀態 % → %"),
          ),
        )
        .orderBy(asc(card_log.id)),
      orm
        .select()
        .from(card_steps)
        .where(
          and(anyOf(card_steps.card_seq, drawn), eq(card_steps.status, "done")),
        )
        .orderBy(asc(card_steps.at)),
      orm.select().from(card_flows).where(anyOf(card_flows.card_seq, drawn)),
    ]);
    return {
      all,
      changes: Map.groupBy(changes, ({ card_seq }) => card_seq),
      steps: Map.groupBy(steps, ({ card_seq }) => card_seq),
      flows: new Map(flows.map((flow) => [flow.card_seq, flow])),
    };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/projects/:id/timeline", async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      if (!projectsOf(me).includes(project))
        throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
      projectsIn(project, me);
      const query = new URL(c.req.url).searchParams;
      const from = Date.parse(query.get("from") ?? "");
      const to = Date.parse(query.get("to") ?? "");
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
        throw invalid("時程的起訖時間無效");
      const { all, changes, steps, flows } = await readTimeline(
        me,
        project,
        from,
        to,
      );
      const people = await peopleMap(c.get("ctx"));
      const nameOf = (id: string | null | undefined) =>
        views.personRef(people, id)?.name || null;
      const keyOf = (seq: number | null) => {
        const card = all.get(seq ?? 0);
        return card ? views.keyOf(card) : null;
      };
      return c.json({
        items: [...all.values()].map((card) => {
          const flow = flows.get(card.seq);
          const { steps: defined } = readJson(flow?.snapshot);
          const actionOf = new Map(
            (Array.isArray(defined) ? defined : []).map(({ id, action }) => [
              id,
              action,
            ]),
          );
          /** 流程裡這種步驟最後一次完成 */
          const lastDone = (action: string) =>
            steps
              .get(card.seq)
              ?.findLast(
                ({ flow_id, step_id }) =>
                  flow_id === flow?.flow_id && actionOf.get(step_id) === action,
              );
          const isRelease = card.is_release === 1;
          return {
            id: views.keyOf(card),
            parentId: keyOf(card.parent_seq),
            title: card.title,
            createdAt: card.created_at,
            doneAt: card.done_at,
            isRelease,
            releaseVersion: isRelease
              ? versionTitle.exec(card.title)?.[1] || card.title
              : null,
            releaseCardId: keyOf(card.release_card_seq),
            releaseAt:
              isRelease && card.status !== "已取消"
                ? lastDone("deploy")?.at || card.done_at
                : null,
            canScheduleRelease: card.type === "工作" || card.type === "阻塞",
            status:
              card.status === "已封存"
                ? card.status
                : readJson(flow?.state).column || card.status,
            submittedAt: lastDone("commit")?.at || null,
            owner: nameOf(card.owner_id),
            developer: nameOf(lastDone("develop")?.by_id),
            changes: (changes.get(card.seq) ?? []).flatMap(({ at, text }) => {
              const change = STATUS_CHANGE.exec(text);
              return change ? [{ at, from: change[1], to: change[2] }] : [];
            }),
          };
        }),
      });
    })
    // 概觀的數字由伺服器算，不受看板一次載入幾張的上限影響
    // days＝瀏覽器那邊每天 0 點的時間（由舊到新，1～31 個），最後一天算到現在
    .get("/api/projects/:id/card-stats", async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      if (!projectsOf(me).includes(project))
        throw new ApiError(403, "PROJECT_FORBIDDEN", "你不屬於這個專案。");
      const days = (new URL(c.req.url).searchParams.get("days") || "")
        .split(",")
        .map((day) => Date.parse(day));
      const inOrder = days.every(
        (day, i) => Number.isFinite(day) && (!i || day > days[i - 1]),
      );
      if (
        days.length > MAX_DAYS ||
        !inOrder ||
        Date.now() - days[0] > (MAX_DAYS + 1) * DAY_MS
      )
        throw invalid(
          "days 要是 1～31 個由舊到新的時間（ISO，逗號分開，最近 32 天內）",
        );
      const from = new Date(days[0]).toISOString();
      const inProject = and(
        eq(cards.project, project),
        me.kind === "human" ? undefined : ne(cards.type, NOTE),
      );
      const [recent, now] = await Promise.all([
        // 完成、新建的卡，updated_at 一定不早於那天
        orm
          .select()
          .from(cards)
          .where(and(gte(cards.updated_at, from), inProject)),
        orm
          .select()
          .from(cards)
          .where(
            and(inArray(cards.status, ["待確認", "受阻", "已完成"]), inProject),
          ),
      ]);
      const { columnOf, isUnverified } = await views.readColumns(now);
      const people = await peopleMap(c.get("ctx"));
      const done = recent
        .flatMap((card) => {
          const { done_at: at } = card;
          return at && at >= from ? [{ card, at }] : [];
        })
        .sort((a, b) => b.at.localeCompare(a.at) || b.card.seq - a.card.seq);
      const brief = (card: Card) => ({
        cardId: views.keyOf(card),
        key: views.keyOf(card),
        project: card.project,
        title: card.title,
        status: card.status,
        ...(card.done_at
          ? { done: views.markOf(people, card.done_by, card.done_at) }
          : {}),
      });
      const summary = (list: Card[]) => ({
        count: list.length,
        oldest: list.flatMap(({ done_at }) => done_at || []).sort()[0] ?? null,
      });
      // 看板「等確認」那一欄
      const review = now.filter(
        (card) => card.type !== NOTE && columnOf(card) === "待確認",
      );
      const stuck = now.filter(({ status }) => status === "受阻");
      return c.json({
        project,
        created: recent.filter(({ created_at }) => created_at >= from).length,
        done: done.length,
        perDay: days.map(
          (day, i) =>
            done.filter(({ at }) => {
              const time = Date.parse(at);
              return time >= day && time < (days[i + 1] ?? Infinity);
            }).length,
        ),
        waiting: now.filter(({ status }) => status === "待確認").length,
        unverified: summary(now.filter(isUnverified)),
        review: {
          count: review.length,
          unverified: summary(
            review.filter(({ status }) => status === "已完成"),
          ),
        },
        stuck: { count: stuck.length, items: stuck.slice(0, 20).map(brief) },
        recentDone: done.slice(0, 5).map(({ card }) => brief(card)),
      });
    });
  return { routes };
}
