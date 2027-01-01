// 登入碼：人在新裝置登入用的，長期有效。只存雜湊，所以要用就產生新的，舊的立刻失效；已登入的裝置不受影響
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { AccountNotices } from "./account-notices.ts";
import { ApiError, type ApiEnv, type Person } from "../api.ts";
import type { Actor as SignedIn } from "./authentication.ts";
import type { Orm } from "../db/client.ts";
import { devices, participants } from "../db/schema.ts";
import { failureOf } from "../db/client.ts";

const DAY_MS = 24 * 60 * 60_000;

interface Deps {
  orm: Orm;
  nowIso(): string;
  requireHuman(me: Person): void;
  notices: Pick<AccountNotices, "add">;
  newToken(): string;
  tokenKey(token: string): Promise<string>;
  invalidatePeople(): void;
}

export function loginCodes({
  orm,
  nowIso,
  requireHuman,
  notices,
  newToken,
  tokenKey,
  invalidatePeople,
}: Deps) {
  /** 哪台裝置產生的；同一台一天只通知一次 */
  async function notify({ id, deviceId, authKind }: SignedIn) {
    const [device] = deviceId
      ? await orm
          .select({ label: devices.label })
          .from(devices)
          .where(eq(devices.id, deviceId))
      : [];
    const unnamed = authKind === "code" ? "用登入碼登入的裝置" : "不明裝置";
    const day = Math.floor(Date.now() / DAY_MS);
    await notices.add(
      id,
      "login_code_read",
      device?.label || unnamed,
      `ntc_code_${deviceId || id}_${day}`,
    );
  }
  async function create(me: SignedIn) {
    requireHuman(me);
    const code = newToken();
    invalidatePeople();
    await orm
      .update(participants)
      .set({ token: await tokenKey(code), updated_at: nowIso() })
      .where(eq(participants.id, me.id));
    await notify(me).catch((error: Error) => {
      console.error("notice failed:", failureOf(error));
    });
    return { code };
  }
  const routes = new Hono<ApiEnv>()
    .get("/api/me/login-code", (c) => {
      requireHuman(c.get("me"));
      throw new ApiError(
        410,
        "CODE_NOT_STORED",
        "平台不保存登入碼原文；要用請產生一組新的（POST /api/me/login-code，舊的會失效）。",
      );
    })
    .post("/api/me/login-code", async (c) =>
      c.json(await create(c.get("me") as SignedIn)),
    )
    // 舊名稱，還有人在用
    .post("/api/me/rotate-code", async (c) =>
      c.json(await create(c.get("me") as SignedIn)),
    );
  return { routes };
}
