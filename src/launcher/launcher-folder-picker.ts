// 在網頁請電腦選資料夾：電腦跳出選擇視窗，主人在電腦上選，選好的才會登記。
// 一台電腦一次只能有一個要求，存在 app_settings；改的時候比對原本的內容，被別人先改了就不算
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type ReadJson,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, launchers } from "../db/schema.ts";
import {
  asksLocally,
  isActiveOf,
  isLauncherOnline,
  type LauncherDevices,
} from "./launcher-devices.ts";
import type { LauncherFolders } from "./launcher-folders.ts";
import { readSetting } from "../access/permission-lists.ts";

const VALID_MS = 120_000;
const RESULTS: unknown[] = ["done", "denied", "unavailable", "timeout"];

interface FolderRequest {
  id: string;
  status: string;
  createdAt: number;
  expiresAt: number;
  /** 選好的資料夾 */
  folder?: string;
}
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
  requireLauncher: LauncherDevices["requireLauncher"];
  folders: LauncherFolders;
}

const keyOf = (launcher: string) => `launcher-folder-request:${launcher}`;
const isWaiting = ({ status }: FolderRequest) =>
  status === "pending" || status === "claimed";
const pending = (message: string) =>
  new ApiError(409, "ALREADY_PENDING", message);
const expired = (message: string) =>
  new ApiError(409, "REQUEST_EXPIRED", message);

export function launcherFolderPicker({
  orm,
  readJson,
  randId,
  requireHuman,
  requireLauncher,
  folders,
}: Deps) {
  async function read(launcher: string) {
    const text = await readSetting(orm, keyOf(launcher));
    let request: FolderRequest | null = null;
    try {
      request = JSON.parse(text || "null") as FolderRequest | null;
    } catch {
      // 壞掉的當沒有
    }
    return { text, request };
  }
  /** before：剛才讀到的內容。回傳有沒有存 */
  async function save(
    launcher: string,
    before: string | undefined,
    request: FolderRequest,
  ) {
    const key = keyOf(launcher);
    const value = JSON.stringify(request);
    const isSame = and(
      eq(app_settings.key, key),
      eq(app_settings.value, before ?? ""),
    );
    const saved =
      before === undefined
        ? await orm
            .insert(app_settings)
            .values({ key, value })
            .onConflictDoNothing({ target: app_settings.key })
            .returning({ key: app_settings.key })
        : await orm
            .update(app_settings)
            .set({ value })
            .where(isSame)
            .returning({ key: app_settings.key });
    return saved.length > 0;
  }
  /** 電腦要回應的那個要求 */
  async function findCurrent(launcher: string, id: string, status: string) {
    const { text, request } = await read(launcher);
    if (
      request?.id !== id ||
      request.status !== status ||
      request.expiresAt <= Date.now()
    )
      throw expired("Folder request expired");
    return { text, request };
  }
  async function findMine(me: Person, id: string) {
    requireHuman(me);
    const [launcher] = await orm
      .select()
      .from(launchers)
      .where(and(eq(launchers.id, id), isActiveOf(me.id)));
    if (!launcher) throw new ApiError(404, "NOT_FOUND", "Computer not found");
    return launcher;
  }

  const MINE = "/api/launchers/:id/folder-request";
  const routes = new Hono<ApiEnv>()
    .post(MINE, async (c) => {
      const launcher = await findMine(c.get("me"), c.req.param("id"));
      if (!isLauncherOnline(launcher))
        throw new ApiError(409, "LAUNCHER_OFFLINE", "Computer is offline");
      if (!(await asksLocally(orm, launcher.id)))
        throw new ApiError(
          409,
          "LAUNCHER_UPDATE_REQUIRED",
          "Update the launcher before selecting a folder",
        );
      const { text, request } = await read(launcher.id);
      const now = Date.now();
      if (request && isWaiting(request) && request.expiresAt > now)
        throw pending("Folder selection is already pending");
      const next = {
        id: randId("lfr"),
        status: "pending",
        createdAt: now,
        expiresAt: now + VALID_MS,
      };
      if (!(await save(launcher.id, text, next)))
        throw pending("Folder selection changed");
      return c.json(next);
    })
    .get(MINE, async (c) => {
      const { id } = await findMine(c.get("me"), c.req.param("id"));
      const { request } = await read(id);
      if (request && isWaiting(request) && request.expiresAt <= Date.now())
        return c.json({ ...request, status: "timeout" });
      return c.json(request ?? {});
    })
    .post("/api/launcher/folder-request/:id/claim", async (c) => {
      const { id } = await requireLauncher(c.req.raw);
      const current = await findCurrent(id, c.req.param("id"), "pending");
      const { text, request } = current;
      if (!(await save(id, text, { ...request, status: "claimed" })))
        throw expired("Folder request changed");
      return c.json({ ok: true, expiresAt: request.expiresAt });
    })
    .post("/api/launcher/folder-request/:id/result", async (c) => {
      const { id } = await requireLauncher(c.req.raw);
      const body = await readJson(c.req.raw);
      const current = await findCurrent(id, c.req.param("id"), "claimed");
      const { text, request } = current;
      const { status, folder } = body;
      if (!RESULTS.includes(status)) throw invalid("Invalid folder result");
      const next = { ...request, status: status as string };
      if (status === "done") {
        // 只收這台電腦登記過的
        const isRegistered =
          typeof folder === "string" &&
          (await folders.find({ launcher_id: id, folder }));
        if (!isRegistered) throw invalid("Folder is not registered");
        next.folder = folder;
      }
      if (!(await save(id, text, next)))
        throw expired("Folder request changed");
      return c.json({ ok: true });
    });
  /** 等電腦來領的要求 */
  async function findPending(launcher: string, now: number) {
    const { request } = await read(launcher);
    const isPending = request?.status === "pending" && request.expiresAt > now;
    return isPending ? request : null;
  }
  return { routes, findPending };
}
export type LauncherFolderPicker = ReturnType<typeof launcherFolderPicker>;
