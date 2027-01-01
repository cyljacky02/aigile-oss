// 配對碼：在登入著的裝置產生八位數字，到新裝置輸入就登入。五分鐘內有效，只能用一次。
// 數字很短，所以全站合起來猜錯五次，就把還沒用的全部作廢，要配對的人重新產生
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { ApiEnv, Person, Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { login_fails, pair_codes, participants } from "../db/schema.ts";
import { keepSoFar } from "../request-transaction.ts";

const VALID_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_GUESSES = 5;
/** 存在猜密碼的那張表，好幾台伺服器才會一起算。「#」開頭不會撞到真的帳號 */
const GUESSES = "#pair";

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  randomBytes(count: number): Uint8Array;
  requireHuman(me: Person): void;
}

export function pairCodes({ orm, db, randomBytes, requireHuman }: Deps) {
  const isUsable = (now: number) =>
    and(isNull(pair_codes.used_at), gt(pair_codes.expires_at, now));
  function randomCode() {
    const bytes = randomBytes(4);
    const number = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
    return String(number % 100_000_000).padStart(8, "0");
  }
  async function isTaken(code: string, now: number) {
    const count = await orm.$count(
      pair_codes,
      and(eq(pair_codes.code, code), isUsable(now)),
    );
    return count > 0;
  }
  /** 他之前產生的就不能用了 */
  async function create(person: string) {
    const now = Date.now();
    const isOld = lt(pair_codes.expires_at, now - DAY_MS);
    await orm
      .delete(pair_codes)
      .where(or(eq(pair_codes.participant_id, person), isOld));
    let code = randomCode();
    while (await isTaken(code, now)) code = randomCode();
    const next = {
      participant_id: person,
      created_at: now,
      expires_at: now + VALID_MS,
      used_at: null,
    };
    await orm
      .insert(pair_codes)
      .values({ code, ...next })
      .onConflictDoUpdate({ target: pair_codes.code, set: next }); // 剛好跟用過的一樣
    return { code, expiresAt: new Date(next.expires_at).toISOString() };
  }

  /** 查之前先算一次。一句做完，同時送來的各拿到不同的次數 */
  async function countGuess() {
    const now = Date.now();
    const { count, last_at } = login_fails;
    const isRecent = sql`${last_at} > ${now - VALID_MS}`;
    const [guess] = await orm
      .insert(login_fails)
      .values({ username: GUESSES, count: 1, last_at: now })
      .onConflictDoUpdate({
        target: login_fails.username,
        set: {
          count: sql`case when ${isRecent} then ${count} + 1 else 1 end`,
          last_at: now,
        },
      })
      .returning({ count });
    keepSoFar(); // 之後回配對失敗，這次也要算
    return guess.count;
  }
  /** 作廢和歸零一起做，歸零後才來的就不會對到舊的碼 */
  async function voidAll() {
    const now = Date.now();
    await db.batch([
      asStatement(
        orm.update(pair_codes).set({ expires_at: now }).where(isUsable(now)),
      ),
      asStatement(
        orm.delete(login_fails).where(eq(login_fails.username, GUESSES)),
      ),
    ]);
    keepSoFar();
  }
  /** 對的那次不算猜。不能整個歸零：不然拿自己的碼配一次，就能重新開始猜 */
  async function takeBackGuess() {
    const { username, count } = login_fails;
    await orm
      .update(login_fails)
      .set({ count: sql`${count} - 1` })
      .where(and(eq(username, GUESSES), gt(count, 0)));
  }
  /** 用掉。回傳是誰的；不對、過期、用過都是 null */
  async function redeem(given: unknown) {
    const code = String(given ?? "").replace(/\D/g, "");
    if (code.length !== 8) return null;
    const guesses = await countGuess();
    // 檢查期限和用掉是同一句，同時送來的只有一個成功
    const [used] =
      guesses > MAX_GUESSES
        ? []
        : await orm
            .update(pair_codes)
            .set({ used_at: Date.now() })
            .where(and(eq(pair_codes.code, code), isUsable(Date.now())))
            .returning({ person: pair_codes.participant_id });
    if (!used) {
      if (guesses >= MAX_GUESSES) await voidAll();
      return null;
    }
    await takeBackGuess();
    const [person] = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, used.person),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      );
    return (person as Person | undefined) ?? null;
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/devices/pair-code",
    async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await create(me.id));
    },
  );
  return { routes, redeem };
}
export type PairCodes = ReturnType<typeof pairCodes>;
