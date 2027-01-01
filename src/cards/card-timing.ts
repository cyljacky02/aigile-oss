// 時間統計：專案的卡片各階段花多久、AI 接的卡片花多久。計算方式跟網頁共用 public/card-timing.js
import { and, asc, desc, eq, exists, gte, inArray } from "drizzle-orm";
import { Hono } from "hono";
import * as z from "zod"; // 用 * 才能去掉沒用到的部分
import "../../public/card-timing.js";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type Person,
  type RequestScope,
  type Viewer,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  card_flows as flows,
  card_log as log,
  card_steps as steps,
  cards,
} from "../db/schema.ts";

interface Interval {
  from: number;
  to: number;
}
interface Timing {
  phases: { id: string; ms: number | null; live: boolean }[];
  returned: { at: string; reason: string }[];
  elapsed: { id: string; ms: number | null; live: boolean };
  incomplete: boolean;
}
interface TimedCard {
  status: string;
  timing: Timing;
}
declare global {
  var AigileCardTiming: {
    cardTiming(card: object, now: number): Timing;
    aggregate(cards: TimedCard[], completeOnly?: boolean): object;
    concurrency(intervals: Interval[]): { max: number; average: number | null };
    time(value: unknown): number | null;
    closed: Set<string>;
  };
}
const { cardTiming, aggregate, concurrency, time, closed } =
  globalThis.AigileCardTiming;

type CardColumns = Pick<
  typeof cards.$inferSelect,
  | "seq"
  | "project"
  | "proj_no"
  | "title"
  | "type"
  | "status"
  | "created_at"
  | "done_at"
  | "verified_at"
  | "updated_at"
>;

interface Deps {
  orm: Orm;
  projectsOf(person: Person): string[];
  peopleMap(ctx: RequestScope, ids: string[]): Promise<Map<string, Person>>;
  isLead(me: Viewer, project: string): Promise<boolean>;
  cardKey(card: CardColumns): string | null;
}

const DAY = 86_400_000;
const CACHE_MS = 3600_000;
const CACHE_MAX = 30;
const iso = (value: number) => new Date(value).toISOString();

const FILTER_MSG = {
  days: "期間只能用最近 7、30 或 90 天",
  card: "流程或卡片類型篩選無效",
};
const text = z.string().default("");
const Filters = z.object({
  days: text
    .transform((value) => Number(value || 30))
    .refine((days) => [7, 30, 90].includes(days), FILTER_MSG.days),
  flow: text.refine((flow) => flow.length <= 120, FILTER_MSG.card),
  type: text.refine(
    (type) => ["", "工作", "阻塞", "決策"].includes(type),
    FILTER_MSG.card,
  ),
});
function readFilters(query: Record<string, string>) {
  const parsed = Filters.safeParse(query);
  if (!parsed.success) throw invalid(parsed.error.issues[0].message);
  return parsed.data;
}

/** 流程的快照與進度；壞掉或沒有就當成空的 */
function readSnapshot(value: string | null): {
  name?: string;
  steps?: { id: string }[];
  column?: string;
  stepId?: string;
  stepName?: string;
} {
  try {
    return JSON.parse(value ?? "") || {};
  } catch {
    return {};
  }
}

function groupByCard<Row extends { card_seq: number }>(rows: Row[]) {
  const byCard = new Map<number, Row[]>();
  for (const row of rows) {
    const list = byCard.get(row.card_seq);
    if (list) list.push(row);
    else byCard.set(row.card_seq, [row]);
  }
  return byCard;
}

export function cardTimingReports({
  orm,
  projectsOf,
  peopleMap,
  isLead,
  cardKey,
}: Deps) {
  const projectCache = new Map<string, { at: number; payload: object }>();

  /** since 之後動過的卡；actor＝只要這個 AI 認領過的 */
  function cohort(
    project: string,
    since: number,
    { actor = "", flow = "", type = "" },
  ) {
    const claimed = orm
      .select({ seq: log.card_seq })
      .from(log)
      .where(
        and(
          eq(log.card_seq, cards.seq),
          eq(log.via, "認領"),
          eq(log.by_id, actor),
        ),
      );
    return orm
      .select({
        seq: cards.seq,
        project: cards.project,
        proj_no: cards.proj_no,
        title: cards.title,
        type: cards.type,
        status: cards.status,
        created_at: cards.created_at,
        done_at: cards.done_at,
        verified_at: cards.verified_at,
        updated_at: cards.updated_at,
        flow_id: flows.flow_id,
        snapshot: flows.snapshot,
        state: flows.state,
      })
      .from(cards)
      .leftJoin(flows, eq(flows.card_seq, cards.seq))
      .where(
        and(
          eq(cards.project, project),
          gte(cards.updated_at, iso(since)),
          inArray(cards.type, ["工作", "阻塞", "決策"]),
          flow ? eq(flows.flow_id, flow) : undefined,
          type ? eq(cards.type, type) : undefined,
          actor ? exists(claimed) : undefined,
        ),
      )
      .orderBy(desc(cards.updated_at), desc(cards.seq));
  }
  type CardRow = Awaited<ReturnType<typeof cohort>>[number];

  async function evidence(rows: CardRow[], now: number) {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.seq);
    const [logs, done] = await Promise.all([
      orm
        .select({
          card_seq: log.card_seq,
          at: log.at,
          by_id: log.by_id,
          via: log.via,
          text: log.text,
        })
        .from(log)
        .where(anyOf(log.card_seq, ids))
        .orderBy(asc(log.card_seq), asc(log.id)),
      orm
        .select({
          card_seq: steps.card_seq,
          flow_id: steps.flow_id,
          step_id: steps.step_id,
          status: steps.status,
          at: steps.at,
        })
        .from(steps)
        .where(anyOf(steps.card_seq, ids))
        .orderBy(asc(steps.card_seq), asc(steps.at)),
    ]);
    const logsByCard = groupByCard(logs);
    const stepsByCard = groupByCard(done);
    return rows.map((row) => {
      const flow = readSnapshot(row.snapshot);
      const state = readSnapshot(row.state);
      const progress = new Map(
        (stepsByCard.get(row.seq) ?? [])
          .filter((step) => step.flow_id === row.flow_id)
          .map((step) => [step.step_id, step]),
      );
      const card = {
        cardId: cardKey(row),
        title: row.title,
        status: state.column || row.status,
        createdAt: row.created_at,
        doneAt: row.done_at,
        verifiedAt: row.verified_at,
        lastAt: row.updated_at,
        step: state.stepName || "",
        currentStepId: state.stepId,
        flowId: row.flow_id,
        flowName: flow.name || "",
        steps: (flow.steps ?? []).map((step) => ({
          ...step,
          ...progress.get(step.id),
        })),
        log: logsByCard.get(row.seq) ?? [],
      };
      return { ...card, timing: cardTiming(card, now) };
    });
  }
  type Card = Awaited<ReturnType<typeof evidence>>[number];

  function belongs(card: Card, from: number, to: number) {
    const at = time(closed.has(card.status) ? card.doneAt : card.lastAt);
    return at !== null && at >= from && at < to;
  }

  /** 這個 AI 認領這張卡的時段：從認領到下一次認領、交接或結案 */
  function claimIntervals(
    card: Card,
    actor: string,
    start: number,
    end: number,
  ) {
    const result: Interval[] = [];
    let began: number | null = null;
    for (const log of card.log) {
      if (log.via !== "交接" && log.via !== "認領") continue;
      if (began !== null)
        result.push({
          from: Math.max(start, began),
          to: Math.min(end, time(log.at) ?? end),
        });
      began = log.via === "認領" && log.by_id === actor ? time(log.at) : null;
    }
    if (
      began !== null &&
      (!closed.has(card.status) || time(card.doneAt) !== null)
    )
      result.push({
        from: Math.max(start, began),
        to: Math.min(end, time(card.doneAt) ?? end),
      });
    return result.filter((interval) => interval.from < interval.to);
  }

  return new Hono<ApiEnv>()
    .get("/api/projects/:id/card-timing", async (c) => {
      const project = c.req.param("id");
      if (!projectsOf(c.get("me")).includes(project))
        throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
      const { days, flow, type } = readFilters(queryOf(c));
      const now = Date.now();
      const key = JSON.stringify([project, days, flow, type]);
      const cached = projectCache.get(key);
      if (cached && now - cached.at < CACHE_MS) return c.json(cached.payload);

      const start = now - days * DAY;
      const previous = start - days * DAY;
      const cards = await evidence(
        await cohort(project, previous, { flow, type }),
        now,
      );
      const current = cards.filter((card) => belongs(card, start, now + 1));
      const earlier = cards.filter((card) => belongs(card, previous, start));
      const stuck = current
        .flatMap((card) => {
          const created = time(card.createdAt);
          return !closed.has(card.status) && card.step && created !== null
            ? [{ card, created }]
            : [];
        })
        .sort((a, b) => a.created - b.created)
        .slice(0, 5)
        .map(({ card: { cardId, title, step } }) => ({ cardId, title, step }));
      const flows = new Map(
        cards
          .filter((card) => card.flowId)
          .map((card) => [
            card.flowId,
            { id: card.flowId, name: card.flowName || card.flowId },
          ]),
      );
      const payload = {
        days,
        from: iso(start),
        until: iso(now),
        current: aggregate(current),
        previous: aggregate(earlier),
        stuck,
        flows: [...flows.values()],
      };
      if (projectCache.size >= CACHE_MAX) {
        const [oldest] = projectCache.keys();
        projectCache.delete(oldest);
      }
      projectCache.set(key, { at: now, payload });
      return c.json(payload);
    })
    .get("/api/participants/:id/card-timing", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      const ai = (await peopleMap(c.get("ctx"), [id])).get(id);
      const query = queryOf(c);
      const project = query.project ?? "";
      if (
        me.kind !== "human" ||
        ai?.kind !== "ai" ||
        !projectsOf(me).includes(project) ||
        !projectsOf(ai).includes(project)
      )
        throw new ApiError(404, "NOT_FOUND", "找不到可查看的 AI 統計");
      if (ai.owner_id !== me.id && !(await isLead(me, project)))
        throw new ApiError(403, "FORBIDDEN", "只有 AI 主人與專案負責人能查看");
      const { days } = readFilters(query);
      const now = Date.now();
      const start = now - days * DAY;
      const cards = await evidence(
        await cohort(project, start, { actor: ai.id }),
        now,
      );
      const claimed = cards
        .map((card) => ({
          card,
          intervals: claimIntervals(card, ai.id, start, now),
        }))
        .filter((item) => item.intervals.length);
      const items = claimed.map(({ card, intervals }) => {
        const overlap = claimed.filter(
          (other) =>
            other.card !== card &&
            intervals.some((a) =>
              other.intervals.some((b) => a.from < b.to && b.from < a.to),
            ),
        );
        return {
          cardId: card.cardId,
          title: card.title,
          status: card.status,
          timing: card.timing,
          concurrent: overlap.map((other) => ({
            cardId: other.card.cardId,
            title: other.card.title,
          })),
        };
      });
      return c.json({
        name: ai.name,
        days,
        from: iso(start),
        until: iso(now),
        current: aggregate(items, true),
        concurrent: concurrency(claimed.flatMap((item) => item.intervals)),
        items,
      });
    });
}
