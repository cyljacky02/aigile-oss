// 證明你是誰，回傳那個人：帳號密碼、登入碼、主機的救援連結。不對的都回 null，不說是哪裡不對
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  ApiError,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { type Credentials, RESCUE_DEVICE } from "./credentials.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, participants, rescue_links } from "../db/schema.ts";
import { deviceLabel } from "./devices.ts";
import type { LoginAttempts } from "./login-attempts.ts";
import {
  hashPassword,
  normUsername,
  PASSWORD_MAX,
  validUsername,
  verifyPassword,
} from "./password.ts";
import { RESCUE_SCOPE_SQL } from "../restore-write-guard.ts";
import { DEVICE_PREFIX, type Sessions } from "./sessions.ts";

type Body = Record<string, unknown>;
interface Deps {
  orm: Orm;
  sessions: Pick<Sessions, "byToken">;
  creds: Pick<Credentials, "find">;
  attempts: LoginAttempts;
  newToken(): string;
  sha256(text: string): Promise<string>;
  peopleMap(ctx: RequestScope): Promise<People>;
  adminIds(people: People): Set<string>;
  /** 還原備份中是誰在還原；沒有在還原是 null */
  readRestorer(): Promise<string | null>;
}

export function localLogins({
  orm,
  sessions,
  creds,
  attempts,
  newToken,
  sha256,
  peopleMap,
  adminIds,
  readRestorer,
}: Deps) {
  async function activeHuman(id: string) {
    const [person] = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, id),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      );
    return (person as Person | undefined) ?? null;
  }

  let unusable: string | null = null;
  /** 沒有這個帳號也算一次雜湊，花的時間才一樣，看不出帳號存不存在 */
  async function verify(password: string, hash: string | undefined) {
    if (hash) return verifyPassword(password, hash);
    unusable ??= await hashPassword(newToken());
    await verifyPassword(password, unusable);
    return false;
  }
  async function byPassword(body: Body) {
    const username = normUsername(body.username);
    const { password } = body;
    if (
      !validUsername(username) ||
      typeof password !== "string" ||
      !password ||
      password.length > PASSWORD_MAX
    ) {
      await verify("x", undefined);
      return null;
    }
    const attempt = await attempts.reserve(username); // 鎖住的話，密碼對也不行
    const credential = await creds.find(username);
    const isRight = await verify(password, credential?.pwd_hash);
    const person =
      isRight && credential
        ? await activeHuman(credential.participant_id)
        : null;
    if (person) await attempts.clear(username);
    else await attempts.fail(username, attempt);
    return person;
  }

  async function byCode(body: Body) {
    const code = String(body.code ?? "").trim();
    if (!code || code.startsWith(DEVICE_PREFIX)) return null;
    const { person } = await sessions.byToken(code);
    if (person?.status !== "active") return null;
    if (person.kind === "human") return person;
    throw new ApiError(
      400,
      "AI_TOKEN",
      "這是 AI 的 Token，只能給 AI 透過 API 使用，不能登入網頁。請貼你本人的登入碼。",
    );
  }

  /** npm run admin-rescue 產生的，十五分鐘內有效、只能用一次、只給管理員 */
  async function byRescue(body: Body, ctx: RequestScope, req: Request) {
    const { token } = body;
    if (!token || typeof token !== "string") return null;
    const now = Date.now();
    const [link] = await orm
      .select()
      .from(rescue_links)
      .where(eq(rescue_links.token_hash, await sha256(token)));
    if (!link || link.used_at || link.expires_at <= now) return null;
    const person = link.participant_id;
    const restorer = await readRestorer();
    const isAllowed = restorer
      ? restorer === person
      : adminIds(await peopleMap(ctx)).has(person);
    if (!isAllowed) return null;
    // 產生之後資料被還原過，就不能用
    const scope = orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, `rescue_scope:${link.id}`));
    const isSameData = sql`coalesce((${scope}), 'generation:') = ${sql.raw(RESCUE_SCOPE_SQL)}`;
    const used = await orm
      .update(rescue_links)
      .set({ used_at: now, used_device: deviceLabel(req, RESCUE_DEVICE) })
      .where(
        and(
          eq(rescue_links.id, link.id),
          isNull(rescue_links.used_at),
          isSameData,
        ),
      )
      .returning({ id: rescue_links.id });
    return used.length ? activeHuman(person) : null;
  }
  return { byPassword, byCode, byRescue };
}
export type LocalLogins = ReturnType<typeof localLogins>;
