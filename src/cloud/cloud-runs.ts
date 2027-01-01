// 叫醒雲端 AI，把排好的輪一步一步跑完。平常收到訊息就在背景跑，排程每十分鐘再接手沒跑完的
import { and, eq, gt, lte } from "drizzle-orm";
import { Hono } from "hono";
import type { ApiEnv, Person } from "../api.ts";
import type { Asked, CloudNotices } from "./cloud-notices.ts";
import type { CloudIdentity } from "./cloud-identity.ts";
import type { CloudQueue } from "./cloud-queue.ts";
import type { CloudTurns } from "./cloud-turns.ts";
import { anyOf, failureOf } from "../db/client.ts";
import { cloud_agents, cloud_runs } from "../db/schema.ts";
import type { ConnectionDeps } from "./model-connections.ts";

/** 背景一次最多跑幾步 */
const BACKGROUND_STEPS = 40;
/** 開始超過這麼久的，不顯示「正在處理」 */
const SHOWN_MS = 15 * 60_000;
const MAX_ERROR = 120;

export interface RunDeps extends Pick<
  ConnectionDeps,
  "orm" | "peopleMap" | "projectsOf"
> {
  background(work: () => Promise<unknown>): void;
  /** 測試關掉，自己呼叫 drain */
  isAuto: boolean;
}
interface Deps extends RunDeps {
  queue: CloudQueue;
  notices: CloudNotices;
  identity: CloudIdentity;
  /** 跑一步之後要再 kick，互相要用，所以晚一點拿 */
  turns(): CloudTurns;
}

export function cloudRuns({
  orm,
  peopleMap,
  projectsOf,
  background,
  isAuto,
  queue,
  notices,
  identity,
  turns,
}: Deps) {
  /** 回傳跑了幾步 */
  async function drain({
    base,
    maxSteps = 1,
  }: { base?: string; maxSteps?: number } = {}) {
    let steps = 0;
    while (steps < maxSteps) {
      const run = await queue.claim();
      if (!run) break;
      if (run === "taken") continue;
      steps++;
      try {
        await turns().step(run, base);
      } catch (error) {
        const { message } = error as Error;
        console.error("cloud step failed:", message);
        const note = `平台內部錯誤：${String(message).slice(0, MAX_ERROR)}`;
        const progress = JSON.parse(run.state || "{}");
        await turns()
          .finish(run, progress, "error", note, base)
          .catch(() => {});
      }
    }
    return steps;
  }
  /** 排程呼叫：補上漏掉的，再接手沒跑完的 */
  async function catchUp(maxSteps: number) {
    const people = await peopleMap({});
    for (const id of await queue.findMissed()) {
      const ai = people.get(id);
      if (ai?.status !== "active") continue;
      // 有些通知不用處理，不為它跑一輪
      const { status, body } = await identity.apiFor(ai)(
        "GET",
        "/api/notifications/count?wake=1",
      );
      const { wake = 0 } = (body ?? {}) as { wake?: number };
      if (status < 300 && wake > 0) await queue.start(id);
    }
    return drain({ maxSteps });
  }
  function kick(base?: string) {
    if (isAuto) background(() => drain({ base, maxSteps: BACKGROUND_STEPS }));
  }
  /** 有訊息、私訊找它們。叫不醒、今天用完次數的，告訴找它的人 */
  async function wake(ids: string[], info: Asked = {}, base?: string) {
    if (!ids.length) return;
    const agents = await orm
      .select()
      .from(cloud_agents)
      .where(anyOf(cloud_agents.ai_id, ids))
      .catch(() => []);
    let isStarted = false;
    for (const agent of agents) {
      const result = await queue.start(agent.ai_id);
      if (result === "started") isStarted = true;
      const notice = { off: notices.tellRequester, full: notices.tellFull };
      if (result === "off" || result === "full")
        await notice[result](agent, info, base).catch((error: unknown) =>
          console.error("cloud notice failed:", failureOf(error)),
        );
    }
    if (isStarted) kick(base);
  }
  /** 訊息區的「正在處理…」：同專案的看得到；在等重試的不算 */
  async function busy(me: Person, people: Map<string, Person>) {
    const now = Date.now();
    const rows = await orm
      .select({ id: cloud_runs.ai_id, tools: cloud_runs.tools })
      .from(cloud_runs)
      .where(
        and(
          eq(cloud_runs.result, "running"),
          lte(cloud_runs.retry_at, now),
          gt(cloud_runs.started_at, now - SHOWN_MS),
        ),
      )
      .catch(() => []);
    const mine = projectsOf(me);
    return rows.flatMap(({ id, tools }) => {
      const ai = people.get(id);
      const isSeen = ai && projectsOf(ai).some((each) => mine.includes(each));
      return isSeen ? [{ participantId: id, name: ai.name, tools }] : [];
    });
  }

  const routes = new Hono<ApiEnv>().get("/api/cloud-ai/busy", async (c) => {
    const people = await peopleMap(c.get("ctx"));
    return c.json({ items: await busy(c.get("me"), people) });
  });
  return { routes, wake, drain, catchUp, kick };
}
