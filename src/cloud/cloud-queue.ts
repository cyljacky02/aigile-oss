// 雲端 AI 排隊要跑的輪（cloud_runs）。一隻一次只跑一輪；狀態都在資料庫，重開或換一台伺服器都能接著跑
import {
  and,
  asc,
  eq,
  inArray,
  lt,
  lte,
  max,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import { usageOf } from "./cloud-usage.ts";
import type { Orm } from "../db/client.ts";
import { cloud_agents, cloud_runs, notifications } from "../db/schema.ts";

/** 每隻每天最多跑幾輪 */
export const DAILY_RUNS = 30;
/** 一步最多佔多久；過了表示那台當掉，別台可以接手 */
const STEP_MS = 120_000;
const SETTLE_MS = 60_000;
export const MAX_REASON = 80;
/** running：正在跑，結束後再跑一輪；full：今天用完了 */
export type Started = "started" | "running" | "full" | "off";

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
  /** 排一輪。isManual：人按的，不算每天的上限 */
  async function start(
    ai: string,
    reason = "",
    { isManual = false } = {},
  ): Promise<Started> {
    const agent = await agentOf(ai);
    if (!agent || agent.state === "error") return "off";
    const remember = (pending: number) =>
      orm
        .update(cloud_agents)
        .set({ pending })
        .where(eq(cloud_agents.ai_id, ai));
    if (!isManual && (await usageOf(orm, ai)).runs >= DAILY_RUNS) return "full";
    const running = await orm.$count(
      cloud_runs,
      and(eq(cloud_runs.ai_id, ai), eq(cloud_runs.result, "running")),
    );
    if (running) {
      await remember(1);
      return "running";
    }
    await orm.insert(cloud_runs).values({
      id: randId("run", 12),
      ai_id: ai,
      started_at: Date.now(),
      reason: reason.slice(0, MAX_REASON),
    });
    await remember(0);
    return "started";
  }
  /**
   * 該跑卻沒在跑的：有通知比上一輪還新。叫醒的時候剛好當機、昨天用完次數，都是這樣補回來。
   * 剛到的先不算，正常的叫醒馬上就會來
   */
  async function findMissed(now = Date.now()) {
    const { ai_id, started_at, result } = cloud_runs;
    const { recipient_id, status, created_at } = notifications;
    const rows = await orm
      .select({
        id: cloud_agents.ai_id,
        newest: sql<string>`(${orm
          .select({ at: max(created_at) })
          .from(notifications)
          .where(
            and(eq(recipient_id, cloud_agents.ai_id), eq(status, "pending")),
          )})`,
        lastRun: sql<number>`(${orm
          .select({ at: max(started_at) })
          .from(cloud_runs)
          .where(eq(ai_id, cloud_agents.ai_id))})`,
      })
      .from(cloud_agents)
      .where(
        and(
          ne(cloud_agents.state, "error"),
          notExists(
            orm
              .select({ id: cloud_runs.id })
              .from(cloud_runs)
              .where(and(eq(ai_id, cloud_agents.ai_id), eq(result, "running"))),
          ),
        ),
      );
    return rows
      .filter(({ newest, lastRun }) => {
        const at = Date.parse(newest); // 沒有通知是 NaN，比起來都不成立
        return at > (lastRun ?? 0) && at < now - SETTLE_MS;
      })
      .map(({ id }) => id);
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
  return { agentOf, start, findMissed, claim, recover };
}
export type CloudQueue = ReturnType<typeof cloudQueue>;
