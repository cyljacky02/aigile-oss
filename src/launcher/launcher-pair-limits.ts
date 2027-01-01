// 猜配對碼的限制：同一個 IP 十分鐘內錯五次，或全站合起來錯五十一次，就鎖十分鐘
import {
  and,
  count,
  countDistinct,
  eq,
  gt,
  gte,
  inArray,
  lte,
  max,
  notExists,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type Person,
  type RequestScope,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  launcher_pair_failures as failures,
  login_fails,
} from "../db/schema.ts";
import { keepSoFar } from "../request-transaction.ts";

const WINDOW_MS = 10 * 60_000;
const MAX_PER_IP = 5;
const MAX_TOTAL = 51;
/** 鎖住的紀錄放在猜密碼的那張表 */
const EVERYONE = "launcher-pair:global";

interface Deps {
  orm: Orm;
  db: Db;
  sha256(text: string): Promise<string>;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
}

export function launcherPairLimits({ orm, db, sha256, requireAdmin }: Deps) {
  /** 時間內錯太多次就鎖住；已經鎖著的不延長 */
  function lockIfTooMany(username: string, now: number, ip?: string) {
    const isRecent = gt(failures.failed_at, now - WINDOW_MS);
    const failed = orm
      .select({
        username: sql<string>`${username}`.as("username"),
        count: count().as("count"),
        last_at: sql<number>`${now}`.as("last_at"),
        locked_until: sql<number>`${now + WINDOW_MS}`.as("locked_until"),
      })
      .from(failures)
      .where(and(isRecent, ip ? eq(failures.ip_key, ip) : undefined))
      .having(gte(count(), ip ? MAX_PER_IP : MAX_TOTAL));
    return orm
      .insert(login_fails)
      .select(failed)
      .onConflictDoUpdate({
        target: login_fails.username,
        set: {
          count: sql`excluded.count`,
          last_at: sql`excluded.last_at`,
          locked_until: sql`excluded.locked_until`,
        },
        setWhere: lte(login_fails.locked_until, sql`excluded.last_at`),
      });
  }

  /** 這個請求的來源 */
  async function forRequest({ headers }: Request, now: number) {
    const address = headers.get("cf-connecting-ip") || "local";
    const ip = `launcher-pair:${await sha256(address)}`;
    const isOurs = inArray(login_fails.username, [ip, EVERYONE]);
    async function assertAllowed() {
      const [lock] = await orm
        .select({ until: max(login_fails.locked_until) })
        .from(login_fails)
        .where(isOurs);
      const retryAfter = Math.ceil(((lock?.until ?? 0) - now) / 1000);
      if (retryAfter > 0)
        throw new ApiError(
          429,
          "PAIR_RATE_LIMIT",
          `請在 ${retryAfter} 秒後再試`,
          { retryAfter },
        );
    }
    /** 記一次錯，回傳要丟的錯誤；剛好鎖住時直接丟鎖住的 */
    async function fail() {
      await assertAllowed();
      const isOld = lte(failures.failed_at, now - WINDOW_MS);
      await db.batch([
        asStatement(orm.delete(failures).where(isOld)),
        asStatement(
          orm.insert(failures).values({ ip_key: ip, failed_at: now }),
        ),
        asStatement(lockIfTooMany(ip, now, ip)),
        asStatement(lockIfTooMany(EVERYONE, now)),
      ]);
      keepSoFar();
      await assertAllowed();
      return new ApiError(
        400,
        "INVALID_PAIR_CODE",
        "配對碼不存在、已使用或已過期",
      );
    }
    /** 用掉配對碼時，在同一句再查一次 */
    const isAllowed = notExists(
      orm
        .select({ username: login_fails.username })
        .from(login_fails)
        .where(and(isOurs, gt(login_fails.locked_until, now))),
    );
    return { assertAllowed, fail, isAllowed };
  }

  const routes = new Hono<ApiEnv>().get(
    "/api/admin/launcher-pair-alert",
    async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "查看配對告警");
      const [lock] = await orm
        .select()
        .from(login_fails)
        .where(
          and(
            eq(login_fails.username, EVERYONE),
            gt(login_fails.locked_until, Date.now()),
          ),
        );
      if (!lock) return c.json({ alert: null });
      const [totals] = await orm
        .select({ failures: count(), sources: countDistinct(failures.ip_key) })
        .from(failures)
        .where(
          and(
            gt(failures.failed_at, lock.last_at - WINDOW_MS),
            lte(failures.failed_at, lock.last_at),
          ),
        );
      return c.json({ alert: { until: lock.locked_until, ...totals } });
    },
  );
  return { routes, forRequest };
}
export type LauncherPairLimits = ReturnType<typeof launcherPairLimits>;
