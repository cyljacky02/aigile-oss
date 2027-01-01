// 電腦登記的資料夾，和取消登記。取消時資料夾裡還有開著的視窗，就先留一筆「取消中」，視窗都關了才真的刪掉
import {
  and,
  count,
  eq,
  exists,
  isNotNull,
  isNull,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  invalid,
  type Person,
  type ReadJson,
  type Statement,
} from "../api.ts";
import { anyOf, asStatement, type Orm } from "../db/client.ts";
import {
  launcher_folder_removals as removals,
  launcher_folders as saved,
  launcher_jobs as jobs,
  launcher_regs as registrations,
  launchers,
  participants,
} from "../db/schema.ts";
import {
  isActiveOf,
  type LauncherDevices,
  lockLauncher,
} from "./launcher-devices.ts";

const MAX_FOLDER = 500;

/** 哪台電腦的哪個資料夾 */
export interface Place {
  launcher_id: string;
  folder: string;
}
type ByFolder =
  typeof saved | typeof jobs | typeof registrations | typeof removals;
export const isIn = (table: ByFolder, { launcher_id, folder }: Place) =>
  and(eq(table.launcher_id, launcher_id), eq(table.folder, folder));

export function readFolder(value: unknown) {
  if (typeof value === "string" && value.trim() && value.length <= MAX_FOLDER)
    return value;
  throw invalid("資料夾路徑無效");
}
export const withdrawn = () =>
  new ApiError(409, "FOLDER_CHANGED", "這筆取消登記要求已撤回。");

interface Deps {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
  requireLauncher: LauncherDevices["requireLauncher"];
}

export function launcherFolders({
  orm,
  db,
  readJson,
  randId,
  requireHuman,
  requireLauncher,
}: Deps) {
  async function find(place: Place) {
    const [found] = await orm
      .select({ folder: saved.folder, generation: saved.generation })
      .from(saved)
      .where(isIn(saved, place));
    return found as typeof found | undefined;
  }
  /** 已經登記過、種類也一樣，就保留原本的編號。gen_ 的啟動器能從網頁停視窗，old_ 的不能 */
  function register(place: Place, folderControl: unknown) {
    const generation = randId(folderControl === 1 ? "gen" : "old");
    const isSameKind = sql`substr(${saved.generation}, 1, 4) = substr(excluded.generation, 1, 4)`;
    return asStatement(
      orm
        .insert(saved)
        .values({ ...place, generation })
        .onConflictDoUpdate({
          target: [saved.launcher_id, saved.folder],
          set: {
            generation: sql`case when ${isSameKind} then ${saved.generation} else excluded.generation end`,
          },
        }),
    );
  }

  /** 登記在這裡的 AI，剛好就是主人確認過的這些。刪掉的 AI 畫面上看不到，不算 */
  function areAll(place: Place, confirmed: string[]) {
    const deleted = orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.id, registrations.ai_id),
          eq(participants.status, "deleted"),
        ),
      );
    const here = and(isIn(registrations, place), notExists(deleted));
    const total = orm
      .select({ total: count() })
      .from(registrations)
      .where(here);
    const other = orm
      .select({ id: registrations.ai_id })
      .from(registrations)
      .where(and(here, not(anyOf(registrations.ai_id, confirmed))));
    return and(sql`(${total}) = ${confirmed.length}`, notExists(other));
  }
  /** 沒有等候中的啟動，也沒有開著的視窗。blocking：只有這種視窗才擋 */
  function isIdle(place: Place, blocking?: SQL) {
    const isOpen = and(
      eq(jobs.status, "opened"),
      isNull(jobs.window_closed_at),
      blocking,
    );
    return notExists(
      orm
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(isIn(jobs, place), or(eq(jobs.status, "pending"), isOpen))),
    );
  }

  async function findRemoval(place: Place, generation: string) {
    const [removal] = await orm
      .select()
      .from(removals)
      .where(and(isIn(removals, place), eq(removals.generation, generation)));
    return removal as typeof removal | undefined;
  }
  /** 可以的話就完成取消。視窗關掉時網頁不一定開著，所以電腦來查工作時也會做。expected：一定要是這一筆 */
  async function finish(
    owner: string,
    place: Place,
    generation: string,
    expected?: string,
  ) {
    const removal = await findRemoval(place, generation);
    if (expected && removal?.id !== expected) return undefined;
    if (!removal || removal.completed_at) return removal;
    const confirmed = JSON.parse(removal.confirmed_ais) as string[];
    const isThis = eq(removals.id, removal.id);
    const isSame = and(isIn(saved, place), eq(saved.generation, generation));
    const isRegistered = exists(
      orm.select({ folder: saved.folder }).from(saved).where(isSame),
    );
    const isActive = exists(
      orm
        .select({ id: launchers.id })
        .from(launchers)
        .where(and(eq(launchers.id, place.launcher_id), isActiveOf(owner))),
    );
    const isDone = exists(
      orm
        .select({ id: removals.id })
        .from(removals)
        .where(and(isThis, isNotNull(removals.completed_at))),
    );
    await db.batch([
      lockLauncher(orm, place.launcher_id),
      asStatement(
        orm
          .update(removals)
          .set({ completed_at: Date.now() })
          .where(
            and(
              isThis,
              isNull(removals.completed_at),
              isActive,
              isRegistered,
              areAll(place, confirmed),
              isIdle(place),
            ),
          ),
      ),
      asStatement(
        orm
          .delete(registrations)
          .where(and(isIn(registrations, place), isDone, isRegistered)),
      ),
      asStatement(orm.delete(saved).where(and(isSame, isDone))),
    ]);
    const [latest] = await orm.select().from(removals).where(isThis);
    return latest as typeof latest | undefined;
  }
  /** 撤回還沒完成的取消，視窗也不用停了。主人另外按了停止的照舊 */
  function withdraw(place: Place, id?: string): Statement[] {
    const isPending = and(
      isIn(removals, place),
      isNull(removals.completed_at),
      id ? eq(removals.id, id) : undefined,
    );
    const pending = orm
      .select({ id: removals.id })
      .from(removals)
      .where(isPending);
    return [
      asStatement(
        orm
          .update(jobs)
          .set({ stop_requested_at: null })
          .where(
            and(
              isIn(jobs, place),
              isNull(jobs.window_closed_at),
              isNull(jobs.wrap_requested_at),
              exists(pending),
            ),
          ),
      ),
      asStatement(orm.delete(removals).where(isPending)),
    ];
  }

  async function findMine(me: Person, launcher: string, id: string) {
    requireHuman(me);
    const [removal] = await orm
      .select({
        id: removals.id,
        launcher_id: removals.launcher_id,
        folder: removals.folder,
        generation: removals.generation,
      })
      .from(removals)
      .innerJoin(launchers, eq(launchers.id, removals.launcher_id))
      .where(
        and(eq(removals.id, id), eq(launchers.id, launcher), isActiveOf(me.id)),
      );
    if (!removal)
      throw new ApiError(404, "NOT_FOUND", "找不到這筆取消登記要求。");
    return removal;
  }

  const ONE = "/api/launchers/:id/folder-removals/:removal";
  const routes = new Hono<ApiEnv>()
    .get(ONE, async (c) => {
      const me = c.get("me");
      const { id, removal } = c.req.param();
      const mine = await findMine(me, id, removal);
      const result = await finish(me.id, mine, mine.generation, mine.id);
      if (!result) throw withdrawn();
      if (!result.completed_at)
        return c.json({ stopping: true, removalId: mine.id });
      const confirmed = JSON.parse(result.confirmed_ais) as string[];
      return c.json({ untied: confirmed.length });
    })
    .post(`${ONE}/withdraw`, async (c) => {
      const { id, removal } = c.req.param();
      const mine = await findMine(c.get("me"), id, removal);
      await db.batch([lockLauncher(orm, id), ...withdraw(mine, mine.id)]);
      if (await orm.$count(removals, eq(removals.id, mine.id)))
        throw new ApiError(409, "FOLDER_CHANGED", "已完成取消登記。");
      return c.json({ withdrawn: true });
    })
    // 在電腦上重新登記，也算撤回取消
    .post("/api/launcher/folders", async (c) => {
      const { id: launcher_id } = await requireLauncher(c.req.raw);
      const { folder, folderControl } = await readJson(c.req.raw);
      const place = { launcher_id, folder: readFolder(folder) };
      await db.batch([
        lockLauncher(orm, launcher_id),
        ...withdraw(place),
        register(place, folderControl),
      ]);
      return c.json(await find(place));
    })
    // 電腦也刪掉了，之後不用再通知它
    .post("/api/launcher/removals/:id/ack", async (c) => {
      const { id } = await requireLauncher(c.req.raw);
      const synced = await orm
        .update(removals)
        .set({
          synced_at: sql`coalesce(${removals.synced_at}, ${Date.now()})`,
        })
        .where(
          and(
            eq(removals.id, c.req.param("id")),
            eq(removals.launcher_id, id),
            isNotNull(removals.completed_at),
          ),
        )
        .returning({ id: removals.id });
      if (!synced.length)
        throw new ApiError(404, "NOT_FOUND", "找不到取消紀錄");
      return c.json({ ok: true });
    });
  return {
    routes,
    find,
    register,
    areAll,
    isIdle,
    findRemoval,
    finish,
    withdraw,
  };
}
export type LauncherFolders = ReturnType<typeof launcherFolders>;
