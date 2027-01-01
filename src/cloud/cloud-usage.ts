// 雲端 AI 今天跑了幾輪、用了多少 token。一天照台灣的日期算
import { and, count, eq, gte, sql } from "drizzle-orm";
import type { Orm } from "../db/client.ts";
import { cloud_agents, cloud_runs } from "../db/schema.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const TAIPEI_MS = 8 * HOUR_MS;

export interface Usage {
  runs: number;
  tokens: number;
}
/** 今天零點 */
function today() {
  const local = Date.now() + TAIPEI_MS;
  return local - (local % DAY_MS) - TAIPEI_MS;
}
/** 今天的日期，例如 2027-01-01 */
export const dayOf = () =>
  new Date(Date.now() + TAIPEI_MS).toISOString().slice(0, 10);
const isToday = () => gte(cloud_runs.started_at, today());
const totals = {
  runs: count(),
  tokens: sql`coalesce(sum(${cloud_runs.tokens}), 0)`.mapWith(Number),
};

export async function usageOf(orm: Orm, ai: string): Promise<Usage> {
  const [usage] = await orm
    .select(totals)
    .from(cloud_runs)
    .where(and(eq(cloud_runs.ai_id, ai), isToday()));
  return usage;
}
/** 模型設定 → 用它的 AI 今天的用量；沒跑過的不在裡面 */
export async function usageByConnection(orm: Orm) {
  const rows = await orm
    .select({ id: cloud_agents.connection_id, ...totals })
    .from(cloud_runs)
    .innerJoin(cloud_agents, eq(cloud_agents.ai_id, cloud_runs.ai_id))
    .where(isToday())
    .groupBy(cloud_agents.connection_id);
  return new Map<string, Usage>(
    rows.map(({ id, ...usage }) => [id, usage] as const),
  );
}
