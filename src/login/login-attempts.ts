// 猜密碼：同一個帳號連錯五次鎖十五分鐘。不存在的帳號也一樣算、一樣鎖，不透露有沒有這個帳號
import { and, eq, lt, sql } from "drizzle-orm";
import { ApiError } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { login_fails } from "../db/schema.ts";
import { keepSoFar } from "../request-transaction.ts";

const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const locked = (until: number) =>
  new ApiError(429, "ACCOUNT_LOCKED", "輸錯太多次，請 15 分鐘後再試。", {
    retryAfter: Math.ceil((until - Date.now()) / 1000),
  });

export function loginAttempts(orm: Orm) {
  const { username, count, last_at, locked_until } = login_fails;

  async function lock(name: string): Promise<never> {
    const until = Date.now() + LOCK_MS;
    await orm
      .update(login_fails)
      .set({ locked_until: until })
      .where(eq(username, name));
    keepSoFar();
    throw locked(until);
  }
  return {
    /** 驗密碼之前先算一次，回傳連續第幾次。一句做完，同時送來的也不會漏算；鎖住的不再拿去驗 */
    async reserve(name: string) {
      const now = Date.now();
      const isInRow = sql`${locked_until} = 0 and ${last_at} >= ${now - LOCK_MS}`;
      const isLocked = sql`${locked_until} > ${now}`;
      const [attempt] = await orm
        .insert(login_fails)
        .values({ username: name, count: 1, last_at: now })
        .onConflictDoUpdate({
          target: username,
          set: {
            count: sql`case when ${isInRow} then ${count} + 1 else 1 end`,
            locked_until: sql`case when ${isLocked} then ${locked_until} else 0 end`,
            last_at: now,
          },
        })
        .returning({ count, until: locked_until });
      keepSoFar(); // 之後回登入失敗，這次也要算
      // 偶爾清掉一天前的
      if (Math.random() < 0.05)
        await orm
          .delete(login_fails)
          .where(and(lt(last_at, now - DAY_MS), lt(locked_until, now)));
      if (attempt.until > now) throw locked(attempt.until);
      if (attempt.count > MAX_FAILS) return lock(name);
      return attempt.count;
    },
    /** 密碼不對。attempt：reserve 回傳的 */
    async fail(name: string, attempt: number) {
      if (attempt >= MAX_FAILS) await lock(name);
    },
    async clear(name: string) {
      await orm.delete(login_fails).where(eq(username, name));
      keepSoFar(); // 密碼對了就歸零，後面因為別的原因沒做成也一樣
    },
  };
}
export type LoginAttempts = ReturnType<typeof loginAttempts>;
