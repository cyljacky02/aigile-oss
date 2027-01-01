// 本機啟動器的電腦：配對時拿到一把 lk_ 金鑰，之後都用它呼叫，資料庫只存雜湊。
// 安全設計：資料夾只能在那台電腦上登記；只有 AI 的主人本人能按「啟動」，管理員也不能代按
import { and, eq, getColumns, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  invalid,
  type Person,
  type ReadJson,
} from "./api.ts";
import { asStatement, type Orm } from "./db/client.ts";
import {
  launcher_jobs as jobs,
  launcher_regs as registrations,
  launchers,
  participants,
} from "./db/schema.ts";
import { readSetting } from "./permission-lists.ts";

/** 不用登入的：配對用一次性碼，其他的自己檢查電腦的金鑰 */
export const OPEN_LAUNCHER_ROUTES = [
  "POST /api/launcher/pair",
  "GET /api/launcher/me",
  "POST /api/launcher/folders",
  "POST /api/launcher/removals/:id/ack",
  "POST /api/launcher/upgrade-status",
  "POST /api/launcher/folder-request/:id/claim",
  "POST /api/launcher/folder-request/:id/result",
  "GET /api/launcher/poll",
  "GET /api/launcher/events",
  "POST /api/launcher/jobs/:id/setup",
  "POST /api/launcher/jobs/:id/approval/claim",
  "POST /api/launcher/jobs/:id/approval/accept",
  "POST /api/launcher/jobs/:id/session",
  "POST /api/launcher/jobs/:id/closed",
  "POST /api/launcher/jobs/:id/ack",
];
/** 這麼久沒連線就算離線 */
export const ONLINE_MS = 90_000;
const SEEN_EVERY_MS = 15_000;
const MAX_NAME = 80;
/** 電腦識別的雜湊，啟動器算好才送來 */
export const MACHINE = /^[0-9a-f]{64}$/;
/** 會先在電腦上問主人同不同意的啟動器 */
export const LOCAL_CONSENT = "local-consent-v1";

export type Launcher = typeof launchers.$inferSelect;
type Seen = Pick<Launcher, "last_seen_at" | "revoked_at">;

export const isLauncherOnline = (
  launcher: Seen | undefined,
  now = Date.now(),
) =>
  !!launcher &&
  !launcher.revoked_at &&
  launcher.last_seen_at > 0 &&
  now - launcher.last_seen_at < ONLINE_MS;
/** 即時通道上代表這台電腦的名字 */
export const channelOf = (id: string) => `ln:${id}`;
/** 每台電腦各一筆的設定 */
export const capabilitiesKey = (id: string) => `launcher-caps:${id}`;
export const versionKey = (id: string) => `launcher-version:${id}`;
export const upgradeKey = (id: string) => `launcher-upgrade:${id}`;
export async function asksLocally(orm: Orm, id: string) {
  const saved = await readSetting(orm, capabilitiesKey(id));
  return (saved ?? "").split(",").includes(LOCAL_CONSENT);
}
/** 他的、沒停用的電腦 */
export const isActiveOf = (owner: string) =>
  and(eq(launchers.owner_id, owner), isNull(launchers.revoked_at));
/** 放在 batch 最前面：同一台電腦的登記一次只改一個 */
export const lockLauncher = (orm: Orm, id: string) =>
  asStatement(
    orm
      .update(launchers)
      .set({ name: launchers.name })
      .where(eq(launchers.id, id)),
  );

interface Deps {
  orm: Orm;
  db: Pick<Db, "batch">;
  readJson: ReadJson;
  sha256(text: string): Promise<string>;
  requireHuman(me: Person): void;
}

export function launcherDevices({
  orm,
  db,
  readJson,
  sha256,
  requireHuman,
}: Deps) {
  /** 用金鑰認出是哪一台。主人停用時，他的電腦也不能用；恢復後照舊 */
  async function requireLauncher({ headers }: Request) {
    const given = (headers.get("authorization") ?? "").trim();
    const token = /^Bearer\s+(\S+)/i.exec(given)?.[1] ?? "";
    if (!token.startsWith("lk_"))
      throw new ApiError(401, "UNAUTHORIZED", "缺少啟動器裝置金鑰");
    const [launcher] = await orm
      .select(getColumns(launchers))
      .from(launchers)
      .innerJoin(participants, eq(participants.id, launchers.owner_id))
      .where(
        and(
          eq(launchers.token_hash, await sha256(token)),
          eq(participants.status, "active"),
        ),
      );
    if (!launcher || launcher.revoked_at)
      throw new ApiError(
        401,
        "LAUNCHER_DISABLED",
        "這台電腦的啟動器已停用或找不到，請重新配對",
      );
    const now = Date.now();
    const isMe = eq(launchers.id, launcher.id);
    // 補上電腦識別：之後設定檔不見、重新配對，也認得是同一台
    const machine_hash = headers.get("x-aigile-machine") ?? "";
    if (MACHINE.test(machine_hash) && launcher.machine_hash !== machine_hash)
      await orm.update(launchers).set({ machine_hash }).where(isMe);
    if (now - launcher.last_seen_at > SEEN_EVERY_MS) {
      await orm.update(launchers).set({ last_seen_at: now }).where(isMe);
      launcher.last_seen_at = now;
    }
    return launcher;
  }
  const notFound = () =>
    new ApiError(404, "NOT_FOUND", "找不到這台電腦的啟動器");

  const routes = new Hono<ApiEnv>()
    .patch("/api/launchers/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const { name } = await readJson(c.req.raw);
      const shown = typeof name === "string" ? name.trim() : "";
      if (!shown || shown.length > MAX_NAME)
        throw invalid("電腦名稱請填 1 到 80 個字");
      const [renamed] = await orm
        .update(launchers)
        .set({ name: shown })
        .where(and(eq(launchers.id, c.req.param("id")), isActiveOf(me.id)))
        .returning({ id: launchers.id, name: launchers.name });
      if (!renamed) throw notFound();
      return c.json(renamed);
    })
    // 登記刪掉、等候中的啟動拒絕；資料夾和開著的視窗紀錄留著
    .post("/api/launchers/:id/disable", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const id = c.req.param("id");
      const isMine = and(eq(launchers.id, id), eq(launchers.owner_id, me.id));
      if (!(await orm.$count(launchers, isMine))) throw notFound();
      const now = Date.now();
      const refused = {
        status: "refused",
        detail: "電腦已停用",
        updated_at: now,
        finished_at: now,
      };
      await db.batch([
        asStatement(
          orm.update(launchers).set({ revoked_at: now }).where(isMine),
        ),
        asStatement(
          orm.delete(registrations).where(eq(registrations.launcher_id, id)),
        ),
        asStatement(
          orm
            .update(jobs)
            .set(refused)
            .where(and(eq(jobs.launcher_id, id), eq(jobs.status, "pending"))),
        ),
      ]);
      return c.json({ disabled: true, id });
    });
  return { routes, requireLauncher };
}
export type LauncherDevices = ReturnType<typeof launcherDevices>;
