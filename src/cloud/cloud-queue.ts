// 雲端 AI 排隊要跑的輪（cloud_runs）。一隻一次只跑一輪；狀態都在資料庫，重開或換一台伺服器都能接著跑
import { and, asc, eq, inArray, lt, lte } from "drizzle-orm";
import { usageOf } from "./cloud-usage.ts";
import type { Orm } from "../db/client.ts";
import { cloud_agents, cloud_runs } from "../db/schema.ts";

/** 每隻每天最多跑幾輪 */
const DAILY_RUNS = 30;
/** 一步最多佔多久；過了表示那台當掉，別台可以接手 */
const STEP_MS = 120_000;
export const MAX_REASON = 80;

export type Agent = typeof cloud_agents.$inferSelect;
export type Run = typeof cloud_runs.$inferSelect;

interface Deps {
  orm: Orm;
  randId(prefix: string, length: number): string;
  invalidatePeople(): void;
}

export function cloudQueue({ orm, randId, invalidatePeople }: Deps) {
  async function agentOf(ai: string) {
    const [agent] = await orm
      .select()
      .from(cloud_agents)
      .where(eq(cloud_agents.ai_id, ai));
    return agent as Agent | undefined;
  }
  /** 回傳有沒有排進去。正在跑就記著，跑完再多跑一輪。isManual：人按的，不算每天的上限 */
  async function start(ai: string, reason = "", { isManual = false } = {}) {
    const agent = await agentOf(ai);
    if (!agent || agent.state === "error") return false;
    const isIt = eq(cloud_agents.ai_id, ai);
    const running = await orm.$count(
      cloud_runs,
      and(eq(cloud_runs.ai_id, ai), eq(cloud_runs.result, "running")),
    );
    if (running) {
      await orm.update(cloud_agents).set({ pending: 1 }).where(isIt);
      return false;
    }
    const { runs } = await usageOf(orm, ai);
    if (!isManual && runs >= DAILY_RUNS) return false;
    await orm.insert(cloud_runs).values({
      id: randId("run", 12),
      ai_id: ai,
      started_at: Date.now(),
      reason: reason.slice(0, MAX_REASON),
    });
    await orm.update(cloud_agents).set({ pending: 0 }).where(isIt);
    return true;
  }
  /** 拿最早的一輪來跑一步。沒有是 null；被別台搶走是 "taken" */
  async function claim() {
    const now = Date.now();
    const isRunning = eq(cloud_runs.result, "running");
    const [run] = await orm
      .select()
      .from(cloud_runs)
      .where(
        and(
          isRunning,
          lt(cloud_runs.lease_until, now),
          lte(cloud_runs.retry_at, now),
        ),
      )
      .orderBy(asc(cloud_runs.started_at))
      .limit(1);
    if (!run) return null;
    const claimed = await orm
      .update(cloud_runs)
      .set({ lease_until: now + STEP_MS })
      .where(
        and(
          eq(cloud_runs.id, run.id),
          eq(cloud_runs.lease_until, run.lease_until),
          isRunning,
        ),
      )
      .returning({ id: cloud_runs.id });
    return claimed.length ? run : "taken";
  }
  /** 這組模型設定修好了：叫不醒的 AI 恢復，留著的通知再跑一輪 */
  async function recover(connection: string) {
    const rows = await orm
      .select({ id: cloud_agents.ai_id })
      .from(cloud_agents)
      .where(
        and(
          eq(cloud_agents.connection_id, connection),
          inArray(cloud_agents.state, ["error", "retry"]),
        ),
      );
    for (const { id } of rows) {
      await orm
        .update(cloud_agents)
        .set({ state: "ready", state_note: "" })
        .where(eq(cloud_agents.ai_id, id));
      invalidatePeople();
      await start(id);
    }
  }
  return { agentOf, start, claim, recover };
}
export type CloudQueue = ReturnType<typeof cloudQueue>;
