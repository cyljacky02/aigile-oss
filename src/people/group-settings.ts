// 群組：名稱、怎麼加入（開放註冊、群組密碼）、第一次設定引導、異動紀錄、即時通道狀態
import { desc, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import {
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, project_events } from "../db/schema.ts";
import { hashPassword, verifyPassword } from "../login/password.ts";

export const DEFAULT_NAME = "Aigile-Switch";
/** 登入頁也要顯示群組名稱 */
export const OPEN_GROUP_ROUTES = ["GET /api/group"];
/** 群組的異動記在 project_events，用這個當專案 id；專案清單不會出現 */
const GROUP = "_group";

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  /** 啟動時的環境變數；網頁設定過就以網頁的為準 */
  defaults: { openJoin: boolean; roomCode: string };
  onRename(): void;
  /** 內建即時通道；沒開是 null */
  live: { size(): number; lastEventAt?(): string | null } | null;
}

function readName(value: unknown) {
  const name = String(value ?? "").trim();
  if (!name || name.length > 30 || /\n/.test(name))
    throw invalid("name 需為 1～30 字，不可換行");
  return name;
}
/** 空字串是清除 */
function readRoomCode(value: unknown) {
  const code = value === null ? "" : String(value);
  if (code && (code.length < 4 || code.length > 64 || /\s/.test(code)))
    throw invalid("群組密碼需為 4～64 字，不可有空白；要清除請送空字串");
  return code;
}

export function groupSettings({
  orm,
  readJson,
  nowIso,
  requireAdmin,
  defaults,
  onRename,
  live,
}: Deps) {
  async function currentName() {
    const [row] = await orm
      .select({ value: app_settings.value })
      .from(app_settings)
      .where(eq(app_settings.key, "group_name"));
    return row?.value || DEFAULT_NAME;
  }
  /** 新的人怎麼加入這個站 */
  async function joinRules() {
    const rows = await orm
      .select()
      .from(app_settings)
      .where(inArray(app_settings.key, ["open_join", "room_code"]));
    const saved = new Map(rows.map(({ key, value }) => [key, value]));
    const open = saved.get("open_join");
    const hash = saved.get("room_code");
    return {
      openJoin: open === undefined ? defaults.openJoin : open === "1",
      roomCodeSet: hash === undefined ? !!defaults.roomCode : !!hash,
      checkRoomCode: async (code: unknown): Promise<boolean> => {
        if (hash === undefined)
          return !defaults.roomCode || code === defaults.roomCode;
        return !hash || (await verifyPassword(String(code ?? ""), hash));
      },
      source: {
        openJoin: open === undefined ? "env" : "web",
        roomCode: hash === undefined ? "env" : "web",
      },
    };
  }
  async function record(me: Person, text: string) {
    await orm
      .insert(project_events)
      .values({ project_id: GROUP, at: nowIso(), actor_id: me.id, text });
  }
  async function rename(me: Person, name: string) {
    const before = await currentName();
    await saveSetting(orm, "group_name", name);
    if (before !== name)
      await record(me, `${me.name} 把群組名稱從「${before}」改成「${name}」`);
    onRename();
  }
  /** 群組密碼只說有沒有設 */
  async function view() {
    const { openJoin, roomCodeSet, source } = await joinRules();
    return { name: await currentName(), openJoin, roomCodeSet, source };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/group", async (c) => c.json({ name: await currentName() }))
    .put("/api/group", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "改群組名稱");
      const name = readName((await readJson(c.req.raw)).name);
      await rename(me, name);
      return c.json({ name });
    })
    // 做完或全部略過，之後不再出現
    .post("/api/setup-wizard/done", async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "完成第一次設定");
      await orm
        .delete(app_settings)
        .where(eq(app_settings.key, "setup_wizard"));
      return c.json({ ok: true });
    })
    .get("/api/group/settings", async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "查看加入設定");
      return c.json(await view());
    })
    .put("/api/group/settings", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "改加入設定");
      const body = await readJson(c.req.raw);
      const { openJoin } = body;
      if ("openJoin" in body && typeof openJoin !== "boolean")
        throw invalid("openJoin 需為 true 或 false");
      const code = "roomCode" in body ? readRoomCode(body.roomCode) : null;
      const name = "name" in body ? readName(body.name) : null;
      if (typeof openJoin === "boolean") {
        const before = (await joinRules()).openJoin;
        await saveSetting(orm, "open_join", openJoin ? "1" : "0");
        if (before !== openJoin)
          await record(
            me,
            openJoin
              ? `${me.name} 開放自己註冊`
              : `${me.name} 關閉開放註冊（只能用邀請連結加入）`,
          );
      }
      if (code !== null) {
        await saveSetting(
          orm,
          "room_code",
          code ? await hashPassword(code) : "",
        );
        await record(
          me,
          code ? `${me.name} 設定群組密碼` : `${me.name} 清除群組密碼`,
        );
      }
      if (name !== null) await rename(me, name);
      return c.json(await view());
    })
    .get("/api/group/events", async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "查看群組異動紀錄");
      const asked = Number(new URL(c.req.url).searchParams.get("limit")) || 20;
      const rows = await orm
        .select()
        .from(project_events)
        .where(eq(project_events.project_id, GROUP))
        .orderBy(desc(project_events.id))
        .limit(Math.trunc(Math.min(Math.max(asked, 1), 100)));
      return c.json({
        items: rows.map(({ at, actor_id, text }) => ({
          at,
          actorId: actor_id,
          text,
        })),
      });
    })
    .get("/api/admin/realtime", async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "查看即時通道狀態");
      return c.json({
        mode: live ? "sse" : "polling",
        lastEventAt: live?.lastEventAt?.() || null,
        pollIntervalSec: live ? 60 : 5,
        fallbackPollIntervalSec: 5,
        backgroundPollIntervalSec: 60,
        ...(live ? { connections: live.size() } : {}),
      });
    });
  return { routes, nameOf: currentName, joinRules, record };
}
