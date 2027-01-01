// 網頁登入的「裝置」：每個瀏覽器一個，本人看得到清單，可以一台一台登出
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { ApiError, type ApiEnv, type Person, type Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { app_settings, devices as saved } from "../db/schema.ts";
import { DEVICE_PREFIX } from "./sessions.ts";

/** 先中先算：Edge、Opera 的名稱裡也有 Chrome，Chrome 裡也有 Safari */
const BROWSERS: [RegExp, string][] = [
  [/Edg\//, "Edge"],
  [/OPR\//, "Opera"],
  [/Firefox\//, "Firefox"],
  [/Chrome\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, "iPhone"],
  [/iPad/, "iPad"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Mac OS X/, "Mac"],
  [/Linux/, "Linux"],
];
const firstIn = (list: [RegExp, string][], text: string) =>
  list.find(([pattern]) => pattern.test(text))?.[1];

/** 本人用來認出是哪一台：「Chrome · Windows」；有 kind 時是「帳號密碼登入 · Safari（iPhone）」 */
export function deviceLabel({ headers }: Request, kind = "") {
  const agent = headers.get("user-agent") ?? "";
  const browser = firstIn(BROWSERS, agent) ?? "其他";
  const system = firstIn(SYSTEMS, agent);
  if (kind) return `${kind} · ${browser}${system ? `（${system}）` : ""}`;
  return system ? `${browser} · ${system}` : browser;
}

interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  randId(prefix: string): string;
  newToken(): string;
  sha256(text: string): Promise<string>;
  /** 最後一次使用後多久過期 */
  loginTtlMs: number;
  requireHuman(me: Person): void;
}

export function devices({
  orm,
  db,
  randId,
  newToken,
  sha256,
  loginTtlMs,
  requireHuman,
}: Deps) {
  /** 要跟別的寫入一起存時用。token 只有這時候看得到，資料庫只存雜湊 */
  async function prepare(
    person: string,
    label: string,
    login_provider = "local",
  ) {
    const token = DEVICE_PREFIX + newToken();
    const now = Date.now();
    const device = {
      id: randId("dev"),
      participant_id: person,
      token_hash: await sha256(token),
      label,
      created_at: now,
      last_used_at: now,
      expires_at: now + loginTtlMs,
      login_provider,
    };
    const statements: Statement[] = [
      // 重設登入之後提醒他重新登入的，不用再提醒
      asStatement(
        orm
          .delete(app_settings)
          .where(eq(app_settings.key, `relogin:${person}`)),
      ),
      asStatement(orm.insert(saved).values(device)),
    ];
    return { token, statements };
  }
  async function issue(person: string, label: string, provider?: string) {
    const { token, statements } = await prepare(person, label, provider);
    await db.batch(statements);
    return token;
  }
  /** 回傳有沒有登出 */
  async function logOut(id: string, person: string) {
    const rows = await orm
      .update(saved)
      .set({ revoked_at: Date.now() })
      .where(
        and(
          eq(saved.id, id),
          eq(saved.participant_id, person),
          isNull(saved.revoked_at),
        ),
      )
      .returning({ id: saved.id });
    return rows.length > 0;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/devices", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const rows = await orm
        .select()
        .from(saved)
        .where(
          and(
            eq(saved.participant_id, me.id),
            isNull(saved.revoked_at),
            gt(saved.expires_at, Date.now()),
          ),
        )
        .orderBy(desc(saved.last_used_at));
      const items = rows.map(({ id, label, created_at, last_used_at }) => ({
        id,
        label,
        createdAt: new Date(created_at).toISOString(),
        lastUsedAt: last_used_at ? new Date(last_used_at).toISOString() : null,
        current: id === me.deviceId,
      }));
      return c.json({ items });
    })
    .post("/api/devices/:id/logout", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const id = c.req.param("id");
      if (!(await logOut(id, me.id)))
        throw new ApiError(404, "NOT_FOUND", "找不到這台裝置");
      return c.json({ ok: true, current: id === me.deviceId });
    })
    // 只登出這台。用登入碼、AI Token 呼叫的沒有裝置，什麼都不做
    .post("/api/auth/logout", async (c) => {
      const { id, deviceId } = c.get("me");
      if (deviceId) await logOut(deviceId, id);
      return c.json({ ok: true });
    });
  return { routes, prepare, issue };
}
export type Devices = ReturnType<typeof devices>;
