// 敏感的操作（停用帳號、改管理員…）前，要在同一台裝置再輸入一次密碼，十分鐘內有效
import { and, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Person,
  type ReadJson,
  type Viewer,
} from "../api.ts";
import type { Actor as SignedIn } from "./authentication.ts";
import type { Credentials } from "./credentials.ts";
import type { Orm } from "../db/client.ts";
import { devices } from "../db/schema.ts";
import type { Directory } from "./directory.ts";
import type { LocalLogins } from "./local-logins.ts";
import type { LoginLimits } from "./login-limits.ts";

const VALID_MS = 10 * 60_000;

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  requireHuman(me: Person): void;
  creds: Pick<Credentials, "read">;
  logins: Pick<LocalLogins, "byPassword">;
  directory(): Pick<Directory, "verify">;
  limits: LoginLimits;
}

export function reauthentication({
  orm,
  readJson,
  requireHuman,
  creds,
  logins,
  directory,
  limits,
}: Deps) {
  /** 用公司帳號登入的是 null：密碼在公司那邊 */
  async function usernameOf({ id, loginProvider }: SignedIn) {
    if (loginProvider === "directory") return null;
    const credential = await creds.read(id);
    if (credential) return credential.username;
    throw new ApiError(403, "PASSWORD_REQUIRED", "請先設定登入密碼");
  }
  function deviceOf({ deviceId }: Viewer) {
    if (deviceId) return deviceId;
    throw new ApiError(403, "DEVICE_REQUIRED", "請在已登入的瀏覽器再次驗證");
  }
  const isMine = (me: Viewer, device: string) =>
    and(
      eq(devices.id, device),
      eq(devices.participant_id, me.id),
      isNull(devices.revoked_at),
      gt(devices.expires_at, Date.now()),
    );
  async function assertRecent(person: Person) {
    requireHuman(person);
    const me = person as SignedIn;
    await usernameOf(me);
    const mine = isMine(me, deviceOf(me));
    const isRecent = gt(devices.reauth_at, Date.now() - VALID_MS);
    if (!(await orm.$count(devices, and(mine, isRecent))))
      throw new ApiError(403, "REAUTH_REQUIRED", "請先在這台裝置再次驗證身分");
  }
  const routes = new Hono<ApiEnv>().post("/api/auth/reauth", async (c) => {
    const me = c.get("me") as SignedIn;
    const req = c.req.raw;
    requireHuman(me);
    const username = await usernameOf(me);
    const device = deviceOf(me);
    limits.assertAllowed(req);
    const body = await readJson(req);
    await limits.assertHuman(req, body.turnstileToken);
    const { password } = body;
    const person = username
      ? await logins.byPassword({ username, password })
      : await directory().verify(body, req);
    if (person?.id !== me.id)
      throw limits.failure(req, "WRONG_PASSWORD", "帳號或密碼不對。");
    const now = Date.now();
    const confirmed = await orm
      .update(devices)
      .set({ reauth_at: now })
      .where(isMine(me, device))
      .returning({ id: devices.id });
    if (!confirmed.length)
      throw new ApiError(403, "DEVICE_REQUIRED", "裝置登入已失效");
    const reauthUntil = new Date(now + VALID_MS).toISOString();
    return c.json({ ok: true, reauthUntil });
  });
  return { routes, assertRecent };
}
