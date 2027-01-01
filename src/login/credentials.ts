// 帳號密碼：設定、修改、忘記目前的密碼。改了密碼，其他地方的登入全部失效
import { and, eq, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import type { AccountNotices } from "./account-notices.ts";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type ReadJson,
  type Viewer,
} from "../api.ts";
import { databaseError, type Orm } from "../db/client.ts";
import {
  credentials as saved,
  devices,
  login_fails,
  pair_codes,
  participants,
} from "../db/schema.ts";
import type { LoginAttempts } from "./login-attempts.ts";
import {
  hashPassword,
  normUsername,
  PASSWORD_MAX,
  PASSWORD_MIN,
  USERNAME_RULE,
  validUsername,
  verifyPassword,
} from "./password.ts";

/** 救援登入的裝置，名稱用這個開頭 */
export const RESCUE_DEVICE = "救援登入";
/** 救援登入後這段時間內改密碼，不用填目前的 */
const RESCUE_MS = 30 * 60_000;
const FORGOT_MAX = 3;
const FORGOT_MS = 60 * 60_000;

type Credential = typeof saved.$inferSelect;
export interface Chosen {
  username: string;
  password: string;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireHuman(me: Person): void;
  attempts: LoginAttempts;
  notices: Pick<AccountNotices, "add">;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  invalidatePeople(): void;
}

/** field：網頁把訊息顯示在那一格下面 */
const wrong = (field: string, message: string) =>
  new ApiError(400, "INVALID_REQUEST", message, { field });
const taken = () =>
  new ApiError(409, "USERNAME_TAKEN", "這個帳號已經有人用了，換一個。", {
    field: "username",
  });
function readUsername(value: unknown) {
  const username = normUsername(value);
  if (!validUsername(username)) throw wrong("username", USERNAME_RULE);
  return username;
}
function readPassword(value: unknown, again: unknown) {
  const password = typeof value === "string" ? value : "";
  if (password.length < PASSWORD_MIN)
    throw wrong("password", `密碼至少 ${PASSWORD_MIN} 碼`);
  if (password.length > PASSWORD_MAX)
    throw wrong("password", `密碼最多 ${PASSWORD_MAX} 碼`);
  if (again !== undefined && again !== password)
    throw wrong("passwordAgain", "兩次輸入的密碼不一樣");
  return password;
}
const view = (credential: Credential | undefined) => ({
  set: !!credential,
  username: credential?.username ?? null,
  updatedAt: credential ? new Date(credential.updated_at).toISOString() : null,
});

export function credentials({
  orm,
  readJson,
  nowIso,
  requireHuman,
  attempts,
  notices,
  newToken,
  tokenKey,
  invalidatePeople,
}: Deps) {
  async function read(id: string) {
    const [row] = await orm
      .select()
      .from(saved)
      .where(eq(saved.participant_id, id));
    return row as Credential | undefined;
  }
  async function find(username: string) {
    const [row] = await orm
      .select()
      .from(saved)
      .where(eq(saved.username, username));
    return row as Credential | undefined;
  }
  async function assertFree(username: string, id: string | null) {
    const owner = await find(username);
    if (owner && owner.participant_id !== id) throw taken();
  }
  /** 沒有 password：只改帳號 */
  async function save(id: string, username: string, password: string | null) {
    const pwd_hash = password ? await hashPassword(password) : null;
    const updated_at = Date.now();
    const changes = pwd_hash
      ? { username, pwd_hash, updated_at }
      : { username, updated_at };
    try {
      if (pwd_hash)
        await orm
          .insert(saved)
          .values({ participant_id: id, username, pwd_hash, updated_at })
          .onConflictDoUpdate({ target: saved.participant_id, set: changes });
      else
        await orm
          .update(saved)
          .set(changes)
          .where(eq(saved.participant_id, id));
    } catch (error) {
      // 檢查之後才被別人搶走
      if ((databaseError(error) as { code?: string }).code === "23505")
        throw taken();
      throw error;
    }
  }
  /** 註冊、接受邀請時選的。admin 留給預設管理員 */
  async function choose(
    body: Record<string, unknown>,
    id: string | null = null,
  ): Promise<Chosen> {
    const username = readUsername(body.username);
    if (username === "admin")
      throw wrong("username", "「admin」是保留帳號，換一個");
    const again = body.passwordAgain ?? body.password;
    const password = readPassword(body.password, again);
    await assertFree(username, id);
    return { username, password };
  }
  /** 帳號可能被別人拿走：其他裝置登出、登入碼換新、還沒用的配對碼作廢。回傳登出幾台 */
  async function signOutOthers(id: string, keep: string | null) {
    const loggedOut = await orm
      .update(devices)
      .set({ revoked_at: Date.now() })
      .where(
        and(
          eq(devices.participant_id, id),
          isNull(devices.revoked_at),
          ne(devices.id, keep ?? ""),
        ),
      )
      .returning({ id: devices.id });
    await orm
      .update(participants)
      .set({ token: await tokenKey(newToken()), updated_at: nowIso() })
      .where(eq(participants.id, id));
    await orm
      .delete(pair_codes)
      .where(
        and(eq(pair_codes.participant_id, id), isNull(pair_codes.used_at)),
      );
    invalidatePeople();
    return loggedOut.length;
  }
  async function deviceOf({ deviceId }: Viewer) {
    if (!deviceId) return undefined;
    const [device] = await orm
      .select({ label: devices.label, created_at: devices.created_at })
      .from(devices)
      .where(eq(devices.id, deviceId));
    return device as { label: string; created_at: number } | undefined;
  }
  /** 用主機的救援連結進來的，就是忘了密碼 */
  async function isRescue(me: Viewer) {
    const device = await deviceOf(me);
    return (
      !!device?.label.startsWith(`${RESCUE_DEVICE} · `) &&
      Date.now() - device.created_at < RESCUE_MS
    );
  }
  async function assertPassword(credential: Credential, password: unknown) {
    const { username, pwd_hash } = credential;
    const attempt = await attempts.reserve(username);
    if (!(await verifyPassword(String(password ?? ""), pwd_hash))) {
      await attempts.fail(username, attempt);
      throw new ApiError(400, "WRONG_PASSWORD", "目前密碼不對");
    }
    await attempts.clear(username);
  }
  const reply = async (id: string, loggedOut: number) => ({
    ...view(await read(id)),
    loggedOut,
  });

  /** 第一次設定要帳號和新密碼；之後要改，先填目前的密碼 */
  async function change(me: Viewer, body: Record<string, unknown>) {
    const current = await read(me.id);
    const username = readUsername(body.username ?? current?.username);
    const { newPassword } = body;
    const isNew =
      newPassword !== undefined && newPassword !== null && newPassword !== "";
    const password = isNew
      ? readPassword(newPassword, body.newPasswordAgain)
      : null;
    if (!current && !password)
      throw invalid(`第一次設定請輸入新密碼（至少 ${PASSWORD_MIN} 碼）`);
    if (current && !(await isRescue(me)))
      await assertPassword(current, body.currentPassword);
    if (current && !password && username === current.username)
      throw invalid("沒有要改的內容");
    await assertFree(username, me.id);
    await save(me.id, username, password);
    const isChanged = !!current && !!password;
    const loggedOut = isChanged ? await signOutOthers(me.id, me.deviceId) : 0;
    return reply(me.id, loggedOut);
  }

  /** 一小時最多三次，從第一次算起。「#」開頭不會撞到真的帳號 */
  async function countForgot(id: string) {
    const username = `#forgot:${id}`;
    const now = Date.now();
    const [last] = await orm
      .select()
      .from(login_fails)
      .where(eq(login_fails.username, username));
    const isSame = !!last && now - last.last_at < FORGOT_MS;
    if (isSame && last.count >= FORGOT_MAX)
      throw new ApiError(
        429,
        "TOO_MANY_RESETS",
        `一小時內最多 ${FORGOT_MAX} 次，請過一陣子再試`,
      );
    const next = isSame
      ? { count: last.count + 1, last_at: last.last_at }
      : { count: 1, last_at: now };
    await orm
      .insert(login_fails)
      .values({ username, ...next })
      .onConflictDoUpdate({ target: login_fails.username, set: next });
  }
  /** 忘了目前的密碼，但這台還登入著：不驗舊的。只有登入碼或 Token 不行 */
  async function replaceForgotten(
    me: Viewer,
    readBody: () => ReturnType<ReadJson>,
  ) {
    if (!me.deviceId)
      throw new ApiError(
        403,
        "DEVICE_REQUIRED",
        "要在已登入的瀏覽器裡操作（用登入碼直接呼叫 API 不行）",
      );
    const current = await read(me.id);
    if (!current) throw invalid("還沒設過帳號密碼，直接設定就好，不用目前密碼");
    const body = await readBody();
    const password = readPassword(body.newPassword, body.newPasswordAgain);
    await countForgot(me.id);
    await save(me.id, current.username, password);
    await attempts.clear(current.username); // 猜錯被鎖的一起解開
    const loggedOut = await signOutOthers(me.id, me.deviceId);
    const device = await deviceOf(me);
    await notices.add(me.id, "password_reset", device?.label ?? "");
    return reply(me.id, loggedOut);
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/me/password", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(view(await read(me.id)));
    })
    .put("/api/me/password", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await change(me, await readJson(c.req.raw)));
    })
    .post("/api/me/password/forgot", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await replaceForgotten(me, () => readJson(c.req.raw)));
    });
  return { routes, read, find, assertFree, choose, save, signOutOthers };
}
export type Credentials = ReturnType<typeof credentials>;
