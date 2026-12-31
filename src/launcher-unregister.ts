// 主人在網頁取消登記資料夾。送出時附上畫面看到的 AI 和視窗，跟現況不一樣就請他重新確認
import { and, eq, exists, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  invalid,
  type Person,
  type ReadJson,
} from "./api.ts";
import { anyOf, asStatement, type Orm } from "./db/client.ts";
import {
  launcher_folder_removals as removals,
  launcher_folders,
  launcher_jobs as jobs,
  launchers,
} from "./db/schema.ts";
import { isActiveOf, lockLauncher } from "./launcher-devices.ts";
import {
  isIn,
  type LauncherFolders,
  type Place,
  withdrawn,
} from "./launcher-folders.ts";
import type { LauncherState } from "./launcher-state.ts";

interface Deps {
  orm: Orm;
  db: Pick<Db, "batch">;
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
  state: LauncherState;
  folders: LauncherFolders;
}
interface Wanted {
  generation: string;
  /** 登記在這裡的 AI */
  confirmed: string[];
  /** 畫面上看到的視窗 */
  sessions: string[];
  /** 舊版啟動器，主人說視窗都自己關了 */
  isManual: boolean;
}

const areTexts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((each) => typeof each === "string");

export function launcherUnregister({
  orm,
  db,
  readJson,
  randId,
  requireHuman,
  state,
  folders,
}: Deps) {
  /** 記下取消要求，並請視窗停止。現況不符就什麼都不寫 */
  async function request(owner: string, place: Place, wanted: Wanted) {
    const { generation, confirmed, sessions, isManual } = wanted;
    const id = randId("rem");
    const now = Date.now();
    const isShown = anyOf(jobs.id, sessions);
    // 舊版的只相信畫面上看到的那幾個；新版的還要停得了，而且是確認過的 AI
    const isBlocking = isManual
      ? not(isShown)
      : or(
          isNull(jobs.stop_hash),
          not(isShown),
          not(anyOf(jobs.ai_id, confirmed)),
        );
    const removal = orm
      .select({
        id: sql<string>`${id}`.as("id"),
        launcher_id: launcher_folders.launcher_id,
        folder: launcher_folders.folder,
        generation: launcher_folders.generation,
        requested_at: sql<number>`${now}`.as("requested_at"),
        confirmed_ais: sql<string>`${JSON.stringify(confirmed)}`.as(
          "confirmed_ais",
        ),
      })
      .from(launcher_folders)
      .innerJoin(launchers, eq(launchers.id, launcher_folders.launcher_id))
      .where(
        and(
          isIn(launcher_folders, place),
          eq(launcher_folders.generation, generation),
          isActiveOf(owner),
          folders.areAll(place, confirmed),
          folders.isIdle(place, isBlocking),
        ),
      );
    const isAccepted = exists(
      orm.select({ id: removals.id }).from(removals).where(eq(removals.id, id)),
    );
    const isOpen = and(
      isIn(jobs, place),
      isShown,
      isNull(jobs.window_closed_at),
      isAccepted,
    );
    const windows = isManual
      ? orm
          .update(jobs)
          .set({ window_closed_at: now })
          .where(and(isOpen, eq(jobs.status, "opened")))
      : orm
          .update(jobs)
          .set({
            stop_requested_at: sql`coalesce(${jobs.stop_requested_at}, ${now})`,
          })
          .where(and(isOpen, isNotNull(jobs.stop_hash)));
    await db.batch([
      lockLauncher(orm, place.launcher_id),
      asStatement(
        orm
          .insert(removals)
          .select(removal)
          .onConflictDoNothing({
            target: [
              removals.launcher_id,
              removals.folder,
              removals.generation,
            ],
          }),
      ),
      asStatement(windows),
    ]);
  }

  const routes = new Hono<ApiEnv>().post(
    "/api/launchers/:id/unregister-folder",
    async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const {
        folder,
        generation,
        confirmedAiIds,
        manuallyClosed,
        sessionIds = [],
      } = await readJson(c.req.raw);
      if (
        typeof folder !== "string" ||
        typeof generation !== "string" ||
        !areTexts(confirmedAiIds) ||
        !areTexts(sessionIds)
      )
        throw invalid("Invalid folder confirmation");
      const { launchers: mine } = await state.read(c.get("ctx"), me);
      const launcher = mine.find(({ id }) => id === c.req.param("id"));
      if (!launcher) throw new ApiError(404, "NOT_FOUND", "找不到這台電腦");
      const isManual = !generation.startsWith("gen_");
      if (isManual && manuallyClosed !== true)
        throw new ApiError(
          409,
          "UPGRADE_REQUIRED",
          "請先在這台電腦更新啟動器並重新登記資料夾。",
        );
      const confirmed = [...new Set(confirmedAiIds)].sort();
      const sessions = [...new Set(sessionIds)];
      const place = { launcher_id: launcher.id, folder };
      const isSame = (removal?: { confirmed_ais: string }) =>
        removal?.confirmed_ais === JSON.stringify(confirmed);
      const done = () => c.json({ untied: confirmed.length });
      const before = await folders.findRemoval(place, generation);
      const isGone = !launcher.folders.includes(folder);
      if (before?.completed_at && isGone && isSame(before)) return done();
      const wanted = { generation, confirmed, sessions, isManual };
      await request(me.id, place, wanted);
      const removal = await folders.findRemoval(place, generation);
      if (!removal || removal.completed_at || !isSame(removal))
        throw new ApiError(
          409,
          "FOLDER_CHANGED",
          "資料夾或視窗狀態已變更，請重新確認。",
        );
      const { id } = removal;
      const result = await folders.finish(me.id, place, generation, id);
      if (!result) throw withdrawn();
      if (result.completed_at) return done();
      return c.json({ stopping: true, removalId: id });
    },
  );
  return { routes };
}
