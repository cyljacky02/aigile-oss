// The counters in src/login.js that must be right when several requests arrive together
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../../../../src/api.ts";
import { login_fails, pair_codes } from "../../drizzle/schema.ts";
import { statement, type Orm } from "./orm.ts";

export function loginAttempts(
  { db, orm }: { db: Db; orm: Orm },
  { lockMs, pairTtlMs }: { lockMs: number; pairTtlMs: number },
) {
  const PAIR = "#pair";
  const { count, last_at, locked_until, username: name } = login_fails;
  return {
    /** Takes one attempt and returns which one it is */
    async reserve(username: string, now: number) {
      const [row] = await orm
        .insert(login_fails)
        .values({ username, count: 1, last_at: now, locked_until: 0 })
        .onConflictDoUpdate({
          target: name,
          set: {
            count: sql`case when ${locked_until} = 0 and ${last_at} >= ${now - lockMs} then ${count} + 1 else 1 end`,
            locked_until: sql`case when ${locked_until} > ${now} then ${locked_until} else 0 end`,
            last_at: now,
          },
        })
        .returning({ count, locked_until });
      return row;
    },
    lock: (username: string, until: number) =>
      orm
        .update(login_fails)
        .set({ locked_until: until })
        .where(eq(name, username)),
    clear: (username: string) =>
      orm.delete(login_fails).where(eq(name, username)),
    forgetOld: (now: number) =>
      orm
        .delete(login_fails)
        .where(and(lt(last_at, now - 86_400_000), lt(locked_until, now))),
    async reservePair(now: number) {
      const [row] = await orm
        .insert(login_fails)
        .values({ username: PAIR, count: 1, last_at: now, locked_until: 0 })
        .onConflictDoUpdate({
          target: name,
          set: {
            count: sql`case when ${last_at} > ${now - pairTtlMs} then ${count} + 1 else 1 end`,
            last_at: now,
          },
        })
        .returning({ count });
      return row.count;
    },
    releasePair: () =>
      orm
        .update(login_fails)
        .set({ count: sql`${count} - 1` })
        .where(and(eq(name, PAIR), gt(count, 0))),
    /** Both or neither */
    voidPairCodes: (now: number) =>
      db.batch(
        [
          orm
            .update(pair_codes)
            .set({ expires_at: now })
            .where(
              and(isNull(pair_codes.used_at), gt(pair_codes.expires_at, now)),
            ),
          orm.delete(login_fails).where(eq(name, PAIR)),
        ].map(statement),
      ),
  };
}
