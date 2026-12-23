// The counters in src/login.js that must be right when several requests arrive together
import type { Db, Row } from "../../../../src/api.ts";

export function loginAttempts(
  db: Db,
  { lockMs, pairTtlMs }: { lockMs: number; pairTtlMs: number },
) {
  const PAIR = "#pair";
  return {
    /** Takes one attempt and returns which one it is */
    async reserve(username: string, now: number) {
      const row = await db.get<Row<"login_fails", "count" | "locked_until">>(
        `INSERT INTO login_fails (username, count, last_at, locked_until) VALUES ($1, 1, $2, 0)
        ON CONFLICT (username) DO UPDATE SET
          count = CASE WHEN login_fails.locked_until = 0 AND login_fails.last_at >= $3 THEN login_fails.count + 1 ELSE 1 END,
          locked_until = CASE WHEN login_fails.locked_until > $2 THEN login_fails.locked_until ELSE 0 END,
          last_at = excluded.last_at
        RETURNING count, locked_until`,
        username,
        now,
        now - lockMs,
      );
      return row!;
    },
    lock: (username: string, until: number) =>
      db.run(
        "UPDATE login_fails SET locked_until = $1 WHERE username = $2",
        until,
        username,
      ),
    clear: (username: string) =>
      db.run("DELETE FROM login_fails WHERE username = $1", username),
    forgetOld: (now: number) =>
      db.run(
        "DELETE FROM login_fails WHERE last_at < $1 AND locked_until < $2",
        now - 86_400_000,
        now,
      ),
    async reservePair(now: number) {
      const row = await db.get<Row<"login_fails", "count">>(
        `INSERT INTO login_fails (username, count, last_at, locked_until) VALUES ($1, 1, $2, 0)
        ON CONFLICT (username) DO UPDATE SET
          count = CASE WHEN login_fails.last_at > $3 THEN login_fails.count + 1 ELSE 1 END,
          last_at = excluded.last_at
        RETURNING count`,
        PAIR,
        now,
        now - pairTtlMs,
      );
      return row!.count;
    },
    releasePair: () =>
      db.run(
        "UPDATE login_fails SET count = count - 1 WHERE username = $1 AND count > 0",
        PAIR,
      ),
    /** Both or neither */
    voidPairCodes: (now: number) =>
      db.batch([
        [
          "UPDATE pair_codes SET expires_at = $1 WHERE used_at IS NULL AND expires_at > $1",
          [now],
        ],
        ["DELETE FROM login_fails WHERE username = $1", [PAIR]],
      ]),
  };
}
