// 登入：每一種方式只負責證明是誰，成功後都一樣發這台裝置的登入
import { Hono } from "hono";
import type { AccountNotices } from "./account-notices.ts";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { type Credentials, RESCUE_DEVICE } from "./credentials.ts";
import { deviceLabel, type Devices } from "./devices.ts";
import type { Directory } from "./directory.ts";
import type { InviteAccept } from "../people/invite-accept.ts";
import type { LocalLogins } from "./local-logins.ts";
import type { LoginLimits } from "./login-limits.ts";
import type { PairCodes } from "./pair-codes.ts";
import { failureOf } from "../db/client.ts";

export const OPEN_LOGIN_ROUTES = [
  "POST /api/auth/:method",
  "POST /api/auth/invite/peek",
];
export const LOGIN_METHODS = ["invite", "pair", "code", "password", "rescue"];
/** 還原備份中還能用的：只有正在還原的那個人能登入 */
const DURING_RESTORE = ["password", "directory", "rescue"];

type Body = Record<string, unknown>;
interface Method {
  verify(
    body: Body,
    ctx: RequestScope,
    req: Request,
    restorer?: string,
  ): Promise<Person | null>;
  code?: string;
  message: string;
  /** 裝置名稱的開頭 */
  device?: string;
  /** 登入後給本人的安全通知 */
  notice?: string;
}
interface Deps {
  readJson: ReadJson;
  peopleMap(ctx: RequestScope): Promise<People>;
  publicView(person: Person, people: People): object;
  readRestorer(): Promise<string | null>;
  limits: LoginLimits;
  logins: LocalLogins;
  pairs: Pick<PairCodes, "redeem">;
  accept: InviteAccept;
  directory(): Directory;
  creds: Pick<Credentials, "signOutOthers">;
  devices: Pick<Devices, "issue">;
  notices: Pick<AccountNotices, "add">;
}

export function loginRoutes({
  readJson,
  peopleMap,
  publicView,
  readRestorer,
  limits,
  logins,
  pairs,
  accept,
  directory,
  creds,
  devices,
  notices,
}: Deps) {
  const methods = new Map<string, Method>([
    [
      "pair",
      {
        verify: (body) => pairs.redeem(body.code),
        message: "配對碼不對或已過期，請在已登入的裝置重新產生",
      },
    ],
    [
      "code",
      {
        verify: logins.byCode,
        message: "登入碼無效。請確認是從同一個網站（網址相同）複製的。",
      },
    ],
    [
      "password",
      {
        verify: logins.byPassword,
        message: "帳號或密碼不對。",
        device: "帳號密碼登入",
        notice: "password_login",
      },
    ],
    [
      "rescue",
      {
        verify: logins.byRescue,
        code: "RESCUE_INVALID",
        message: "這個救援連結已失效（15 分鐘、只能用一次）。請聯絡管理員。",
        device: RESCUE_DEVICE,
        notice: "rescue_login",
      },
    ],
    [
      "directory",
      {
        verify: (body, _, req, restorer) =>
          directory().verify(body, req, restorer),
        message: "公司帳號或密碼不對。",
        device: "公司登入",
      },
    ],
  ]);
  const suspended = () =>
    new ApiError(
      503,
      "RESTORE_IN_PROGRESS",
      "資料還原中，僅匯入的操作者能登入",
    );

  async function logIn(name: string, ctx: RequestScope, req: Request) {
    const restorer = await readRestorer();
    if (restorer !== null && !DURING_RESTORE.includes(name)) throw suspended();
    const method = methods.get(name);
    const isInvite = name === "invite";
    const isOff = name === "directory" && !directory().enabled;
    if ((!method && !isInvite) || isOff)
      throw new ApiError(404, "NOT_FOUND", "沒有這種登入方式");
    limits.assertAllowed(req);
    const body = await readJson(req);
    await limits.assertHuman(req, body.turnstileToken);
    if (!method) {
      const { person, token, workspace } = await accept.accept(body, ctx, req);
      const participant = publicView(person, await peopleMap(ctx));
      return { token, participant, ...(workspace ? { workspace } : {}) };
    }

    const { verify, code = "LOGIN_FAILED", message, device, notice } = method;
    const person = await verify(body, ctx, req, restorer ?? undefined);
    if (!person) throw limits.failure(req, code, message);
    if (restorer !== null && person.id !== restorer) throw suspended();
    // 會用到救援，帳號可能已經被別人拿走：先把別的登入全部收掉
    if (name === "rescue") await creds.signOutOthers(person.id, null);
    const label = deviceLabel(req, device);
    const provider = name === "directory" ? "directory" : "local";
    const token = await devices.issue(person.id, label, provider);
    if (notice)
      await notices.add(person.id, notice, label).catch((error: Error) => {
        console.error("notice failed:", failureOf(error));
      });
    return { token, participant: publicView(person, await peopleMap(ctx)) };
  }
  const routes = new Hono<ApiEnv>()
    // 收到邀請的人打開連結時，畫面要的資料
    .post("/api/auth/invite/peek", async (c) => {
      const req = c.req.raw;
      limits.assertAllowed(req);
      const { token } = await readJson(req);
      return c.json(await accept.peek(token, c.get("ctx"), req));
    })
    .post("/api/auth/:method", async (c) =>
      c.json(await logIn(c.req.param("method"), c.get("ctx"), c.req.raw)),
    );
  return { routes };
}
