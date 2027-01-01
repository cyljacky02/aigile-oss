// 每十分鐘一次：重送失敗的、撿回送到一半的、處理等太久的，順便刪掉過期的投遞紀錄
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { failureOf } from "../../db/client.ts";
import { flow_runs as runs } from "../../db/schema.ts";
import type { FlowDeliveries } from "./flow-deliveries.ts";
import type { DeliveryStore } from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import { OPEN_STATES, type Run } from "./flow-run-records.ts";
import type { FlowRunResults } from "./flow-run-results.ts";

const BATCH = 10;
/** 每筆可能等到逾時，一輪不送太多，免得拖住其他排程 */
const MAX_DELIVERIES = 4;

export function flowOutsideSchedule({
  orm,
  ready,
  deliveries,
  sendDelivery,
  sendRun,
  results,
}: Pick<FlowOutsideDeps, "orm" | "ready"> & {
  deliveries: DeliveryStore;
  sendDelivery: FlowDeliveries["send"];
  sendRun(id: string): Promise<void>;
  results: FlowRunResults;
}) {
  async function advance(run: Run) {
    const { id, kind, state, tries } = run;
    if (state === "queued" && kind !== "script") return sendRun(id);
    if (state === "queued") {
      // 沒人領也算試了一次，不會一直等
      const counted = await orm
        .update(runs)
        .set({ tries: sql`${runs.tries} + 1` })
        .where(
          and(eq(runs.id, id), eq(runs.state, "queued"), eq(runs.tries, tries)),
        )
        .returning({ id: runs.id });
      if (counted.length)
        await results.fail(
          { ...run, tries: tries + 1 },
          "電腦一直離線，沒有人領",
        );
      return;
    }
    let why = kind === "script" ? "跑太久，沒有回報" : "送到一半中斷";
    if (state === "waiting")
      why = kind === "trigger" ? "期限到了，外面沒有打進來" : "等不到對方回報";
    await results.fail(run, why, false, { keepsClaim: kind === "script" });
  }
  /** 回傳處理了幾筆。一筆出錯不影響其他筆 */
  async function tick(now = Date.now()) {
    const due: Run[] = await orm
      .select()
      .from(runs)
      .where(and(inArray(runs.state, OPEN_STATES), lte(runs.next_at, now)))
      .orderBy(asc(runs.next_at))
      .limit(BATCH);
    const room = Math.max(1, Math.min(MAX_DELIVERIES, BATCH - due.length));
    const outgoing = await deliveries.listDue(now, room);
    await deliveries.removeExpired(now);
    const count = due.length + outgoing.length;
    if (!count) return 0;
    await ready();
    const report = (what: string, id: string) => (error: unknown) =>
      console.error(what, id, failureOf(error));
    for (const { id } of outgoing)
      await sendDelivery(id, now).catch(report("flow delivery failed:", id));
    for (const run of due)
      await advance(run).catch(report("flow run failed:", run.id));
    return count;
  }
  return { tick };
}
