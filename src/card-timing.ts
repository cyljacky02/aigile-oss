// 時間統計：專案的卡片各階段花多久、AI 接的卡片花多久。計算方式跟網頁共用 public/card-timing.js
import { Hono } from "hono";
import * as z from "zod"; // 用 * 才能去掉沒用到的部分
import "../public/card-timing.js";
import {
  ApiError,
  invalid,
  queryOf,
  type ApiEnv,
  type Db,
  type Person,
  type RequestScope,
  type Viewer,
} from "./api.ts";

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

interface CardRow {
  seq: number;
  project: string;
  proj_no: number | null;
  title: string;
  status: string;
  created_at: string;
  done_at: string | null;
  verified_at: string | null;
  updated_at: string;
  flow_id: string | null;
  snapshot: string | null;
  state: string | null;
}
interface LogRow {
  card_seq: number;
  at: string;
  by_id: string;
  via: string;
  text: string;
}
interface StepRow {
  card_seq: number;
  flow_id: string;
  step_id: string;
  status: string;
  at: string;
}

interface Deps {
  db: Db;
  projectsOf(person: Person): string[];
  peopleMap(ctx: RequestScope, ids: string[]): Promise<Map<string, Person>>;
  isLead(me: Viewer, project: string): Promise<boolean>;
  cardKey(card: CardRow): string | null;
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
  db,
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
    const filters = [
      flow && ["AND f.flow_id = ?", flow],
      type && ["AND c.type = ?", type],
      actor && [
        "AND EXISTS (SELECT 1 FROM card_log l WHERE l.card_seq = c.seq AND l.via = '認領' AND l.by_id = ?)",
        actor,
      ],
    ].filter((filter) => filter !== "");
    return db.all<CardRow>(
      `SELECT c.seq, c.project, c.proj_no, c.title, c.type, c.status, c.created_at, c.done_at, c.verified_at, c.updated_at,
      f.flow_id, f.snapshot, f.state FROM cards c LEFT JOIN card_flows f ON f.card_seq = c.seq
      WHERE c.project = ? AND c.updated_at >= ? AND c.type IN ('工作', '阻塞', '決策')
      ${filters.map(([clause]) => clause).join(" ")}
      ORDER BY c.updated_at DESC, c.seq DESC`,
      project,
      iso(since),
      ...filters.map(([, value]) => value),
    );
  }

  async function evidence(cards: CardRow[], now: number) {
    if (!cards.length) return [];
    const ids = JSON.stringify(cards.map((card) => card.seq));
    const [logs, steps] = await Promise.all([
      db.all<LogRow>(
        "SELECT card_seq, at, by_id, via, text FROM card_log WHERE card_seq IN (SELECT value FROM json_each(?)) ORDER BY card_seq, id",
        ids,
      ),
      db.all<StepRow>(
        "SELECT card_seq, flow_id, step_id, status, at FROM card_steps WHERE card_seq IN (SELECT value FROM json_each(?)) ORDER BY card_seq, at",
        ids,
      ),
    ]);
    const logsByCard = groupByCard(logs);
    const stepsByCard = groupByCard(steps);
    return cards.map((row) => {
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
