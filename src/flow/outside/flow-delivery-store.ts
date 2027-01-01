// 投遞紀錄（flow_deliveries）：每一筆對外送出的請求和結果。排隊中的事件也在這裡，送完只留遮過的內容，三十天後刪掉
import { and, asc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import type { Orm } from "../../db/client.ts";
import { flow_deliveries as deliveries } from "../../db/schema.ts";
import type { Outcome } from "./flow-request.ts";

const KEEP_MS = 30 * 24 * 60 * 60_000;
/** 排程一次最多刪幾筆 */
const EXPIRE_COUNT = 100;

export type Delivery = typeof deliveries.$inferSelect;
type NewDelivery = typeof deliveries.$inferInsert;
/** 這個時間以前的已經過期 */
export const expiredBefore = (now = Date.now()) => now - KEEP_MS;

const resultOf = (outcome: Outcome) => ({
  updated_at: Date.now(),
  target_hash: outcome.targetHash ?? null,
  request: outcome.request ? JSON.stringify(outcome.request) : null,
  response: outcome.response ?? null,
  status: outcome.status ?? null,
  ms: outcome.ms ?? null,
  error: outcome.error ?? null,
  replayable: outcome.replayable ? 1 : 0,
});

export function deliveryStore(orm: Orm) {
  /** 排進去等著送。同一個 id 只排一次 */
  const queue = ({
    input,
    ...delivery
  }: Pick<
    Delivery,
    "id" | "project" | "conn_id" | "conn_name" | "kind" | "event" | "max_tries"
  > &
    Partial<Pick<Delivery, "card_seq" | "card_key">> & { input: unknown }) => {
    const now = Date.now();
    return orm
      .insert(deliveries)
      .values({
        ...delivery,
        input: JSON.stringify(input),
        state: "queued",
        next_at: now,
        created_at: now,
        updated_at: now,
      })
      .onConflictDoNothing({ target: deliveries.id });
  };
  /** 已經送完的記一筆。同一筆重試就更新，晚到的舊結果不蓋掉新的 */
  async function record(
    delivery: Omit<NewDelivery, "updated_at" | "tries"> & { tries: number },
    outcome: Outcome,
  ) {
    const { state, tries } = delivery;
    const result = resultOf(outcome);
    await orm
      .insert(deliveries)
      .values({ ...delivery, ...result })
      .onConflictDoUpdate({
        target: deliveries.id,
        set: { state, tries, ...result },
        setWhere: lte(deliveries.tries, tries),
      });
  }
  /** 拿來送：算一次，過了 retryMs 沒有結果別人可以再拿。沒拿到是 false */
  async function claim(id: string, now: number, retryMs: number) {
    const claimed = await orm
      .update(deliveries)
      .set({
        state: "sending",
        tries: sql`${deliveries.tries} + 1`,
        next_at: now + retryMs,
        updated_at: now,
      })
      .where(
        and(
          eq(deliveries.id, id),
          inArray(deliveries.state, ["queued", "sending"]),
          lte(deliveries.next_at, now),
          lt(deliveries.tries, deliveries.max_tries),
        ),
      )
      .returning({ id: deliveries.id });
    return claimed.length > 0;
  }
  /** 這一次的結果；nextAt 有值表示之後再送。已經被別人拿走重送的不寫，回傳 false */
  async function finish(
    { id, tries }: Delivery,
    outcome: Outcome,
    cardKey: string | null,
    nextAt: number | null,
  ) {
    const state = outcome.ok ? "ok" : "failed";
    const finished = await orm
      .update(deliveries)
      .set({
        ...resultOf(outcome),
        state: nextAt ? "queued" : state,
        next_at: nextAt,
        card_key: cardKey,
        ...(nextAt ? {} : { input: null }),
      })
      .where(
        and(
          eq(deliveries.id, id),
          eq(deliveries.state, "sending"),
          eq(deliveries.tries, tries),
        ),
      )
      .returning({ id: deliveries.id });
    return finished.length > 0;
  }
  async function find(id: string) {
    const [delivery] = await orm
      .select()
      .from(deliveries)
      .where(eq(deliveries.id, id));
    return delivery as Delivery | undefined;
  }
  /** 到時間的，先到期的先送 */
  const listDue = (now: number, count: number) =>
    orm
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(lte(deliveries.next_at, now))
      .orderBy(asc(deliveries.next_at))
      .limit(count);
  async function removeExpired(now: number) {
    const expired = orm
      .select({ id: deliveries.id })
      .from(deliveries)
      .where(lt(deliveries.created_at, expiredBefore(now)))
      .orderBy(asc(deliveries.created_at))
      .limit(EXPIRE_COUNT);
    await orm.delete(deliveries).where(inArray(deliveries.id, expired));
  }
  return { queue, record, claim, finish, find, listDue, removeExpired };
}
export type DeliveryStore = ReturnType<typeof deliveryStore>;
