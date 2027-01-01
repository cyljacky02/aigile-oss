// 主人在網頁按「啟動」：選電腦和資料夾，留一筆等候中的啟動，那台電腦領走、在電腦上問過主人才開
import { and, desc, eq, isNull, ne, notExists, sql } from "drizzle-orm";
import { Hono } from "hono";
import { toolDef } from "../ai/agent-tools.ts";
import {
  ApiError,
  type ApiEnv,
  type Db,
  invalid,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  launcher_folder_removals as removals,
  launcher_folders as folders,
  launcher_jobs as jobs,
  launcher_regs as registrations,
  launchers,
} from "../db/schema.ts";
import {
  asksLocally,
  channelOf,
  isActiveOf,
  isLauncherOnline,
  lockLauncher,
} from "./launcher-devices.ts";
import { isIn } from "./launcher-folders.ts";
import type { LauncherState } from "./launcher-state.ts";
import { folderOf } from "../ai/onboarding-facts.ts";
import type { Member } from "../people/people.ts";
import { keepSoFar } from "../request-transaction.ts";

interface Deps {
  orm: Orm;
  db: Db;
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<Map<string, Member>>;
  /** 管理員關掉的工具不能啟動 */
  assertToolOn(tool: unknown): Promise<void>;
  state: LauncherState;
  /** 沒有即時通道是 null，電腦要等下次輪詢 */
  live: { toPeople(ids: string[], type: string, data: object): unknown } | null;
}

const notFound = (message: string) => new ApiError(404, "NOT_FOUND", message);
const alreadyPending = () =>
  new ApiError(409, "ALREADY_PENDING", "這隻 AI 正在啟動");
const CHOOSE = "請選擇已登記的電腦與資料夾";

export function launcherJobs({
  orm,
  db,
  readJson,
  randId,
  requireHuman,
  peopleMap,
  assertToolOn,
  state,
  live,
}: Deps) {
  async function findStartable(ctx: RequestScope, me: Person, id: string) {
    const ai = (await peopleMap(ctx)).get(id);
    if (ai?.kind !== "ai" || ai.cloud_conn || ai.status === "deleted")
      throw notFound("找不到這隻 AI");
    if (ai.owner_id !== me.id)
      throw new ApiError(403, "FORBIDDEN", "只有這隻 AI 的主人能按「啟動」");
    if (ai.status !== "active")
      throw new ApiError(409, "AI_DISABLED", "這隻 AI 已停用，請先重新啟用。");
    return ai;
  }
  async function findOwn(
    ctx: RequestScope,
    me: Person,
    id: string,
    message: string,
  ) {
    requireHuman(me);
    const ai = (await peopleMap(ctx)).get(id);
    if (ai?.kind !== "ai" || ai.owner_id !== me.id) throw notFound(message);
    return ai;
  }

  const PLACE = {
    launcher_id: folders.launcher_id,
    folder: folders.folder,
    generation: folders.generation,
    launcher: launchers,
  };
  /** 畫面上選的電腦和資料夾；沒選就用這隻 AI 上次登記的 */
  async function findPlace(
    me: Person,
    ai: Person,
    target: Record<string, unknown> | null,
  ) {
    const { launcherId, folder, tool } = target ?? {};
    if (launcherId === undefined && folder === undefined) {
      const [last] = await orm
        .select({
          ...PLACE,
          tool: registrations.tool,
          agent: registrations.agent,
        })
        .from(registrations)
        .innerJoin(
          folders,
          and(
            eq(folders.launcher_id, registrations.launcher_id),
            eq(folders.folder, registrations.folder),
          ),
        )
        .innerJoin(launchers, eq(launchers.id, registrations.launcher_id))
        .where(and(eq(registrations.ai_id, ai.id), isActiveOf(me.id)))
        .orderBy(desc(registrations.updated_at))
        .limit(1);
      return last as typeof last | undefined;
    }
    if (typeof launcherId !== "string" || typeof folder !== "string")
      throw invalid(CHOOSE);
    if (!launcherId || !folder) throw invalid(CHOOSE);
    const [chosen] = await orm
      .select(PLACE)
      .from(folders)
      .innerJoin(launchers, eq(launchers.id, folders.launcher_id))
      .where(
        and(
          isActiveOf(me.id),
          eq(launchers.id, launcherId),
          eq(folders.folder, folder),
        ),
      );
    return chosen && { ...chosen, tool: tool as string, agent: folderOf(ai) };
  }

  async function launch(
    ctx: RequestScope,
    me: Person,
    id: string,
    req: Request,
  ) {
    const ai = await findStartable(ctx, me, id);
    const target = (await readJson(req)) as Record<string, unknown> | null;
    const place = await findPlace(me, ai, target);
    if (!place) throw new ApiError(409, "WORKSPACE_CHANGED", CHOOSE);
    const { launcher, generation, tool } = place;
    const removing = orm
      .select({ id: removals.id })
      .from(removals)
      .where(and(isIn(removals, place), isNull(removals.completed_at)));
    async function assertNotRemoving() {
      if ((await removing).length)
        throw new ApiError(
          409,
          "REMOVAL_PENDING",
          "資料夾正在取消登記，請先撤回再啟動。",
        );
    }
    await assertNotRemoving();
    if (!toolDef(tool)?.launcher) throw invalid("請選擇支援的工具");
    await assertToolOn(tool);

    const now = Date.now();
    const job = {
      id: randId("ljob"),
      owner_id: me.id,
      ai_id: ai.id,
      launcher_id: launcher.id,
      agent: place.agent,
      folder: place.folder,
      tool,
      created_at: now,
      updated_at: now,
    };
    if (!isLauncherOnline(launcher, now)) {
      await orm.insert(jobs).values({
        ...job,
        status: "offline",
        detail: "電腦不在線",
        finished_at: now,
      });
      keepSoFar(); // 啟動紀錄看得到這次沒開成
      throw new ApiError(
        409,
        "LAUNCHER_OFFLINE",
        `「${launcher.name || "電腦"}」目前離線，無法啟動`,
        { jobId: job.id },
      );
    }
    // 每次都要在電腦上問過，而且問的時候可以取消；舊版啟動器做不到，要先更新
    if (!(await asksLocally(orm, launcher.id)))
      throw new ApiError(
        409,
        "LAUNCHER_UPDATE_REQUIRED",
        "Update the launcher before binding a new AI",
      );
    await state.expire(me.id, now);
    const pending = orm
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.ai_id, ai.id), eq(jobs.status, "pending")));
    if ((await pending).length) throw alreadyPending();
    // 寫入的同一句再查一次：資料夾沒重新登記、沒在取消、沒有別筆等候中
    const waiting = orm
      .select({
        id: sql<string>`${job.id}`.as("id"),
        owner_id: sql<string>`${job.owner_id}`.as("owner_id"),
        ai_id: sql<string>`${job.ai_id}`.as("ai_id"),
        launcher_id: folders.launcher_id,
        agent: sql<string>`${job.agent}`.as("agent"),
        folder: folders.folder,
        tool: sql<string>`${job.tool}`.as("tool"),
        status: sql<string>`'pending'`.as("status"),
        detail: sql<string>`'local_consent_required'`.as("detail"),
        created_at: sql<number>`${now}`.as("created_at"),
        updated_at: sql<number>`${now}`.as("updated_at"),
      })
      .from(folders)
      .where(
        and(
          isIn(folders, place),
          eq(folders.generation, generation),
          notExists(removing),
          notExists(pending),
        ),
      );
    const [, added] = await db.batch([
      lockLauncher(orm, launcher.id),
      asStatement(orm.insert(jobs).select(waiting)),
    ]);
    if (!added) {
      await assertNotRemoving();
      throw alreadyPending();
    }
    live?.toPeople([channelOf(launcher.id)], "launch", {
      jobId: job.id,
      aiId: ai.id,
      at: now,
    });
    return {
      id: job.id,
      aiId: ai.id,
      launcherId: launcher.id,
      launcherName: launcher.name,
      status: "pending",
      createdAt: new Date(now).toISOString(),
    };
  }

  const routes = new Hono<ApiEnv>()
    .post("/api/my-ais/:id/launch", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const id = c.req.param("id");
      return c.json({ job: await launch(c.get("ctx"), me, id, c.req.raw) });
    })
    // 在電腦上按同意之前都可以取消
    .delete("/api/my-ais/:id/launch/:jobId", async (c) => {
      const me = c.get("me");
      const { id, jobId } = c.req.param();
      const ai = await findOwn(c.get("ctx"), me, id, "AI not found");
      const now = Date.now();
      const cancelled = await orm
        .update(jobs)
        .set({
          status: "cancelled",
          detail: "",
          updated_at: now,
          finished_at: now,
        })
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.ai_id, ai.id),
            eq(jobs.owner_id, me.id),
            eq(jobs.status, "pending"),
            ne(jobs.detail, "local_confirmed"),
          ),
        )
        .returning({ id: jobs.id });
      if (!cancelled.length)
        throw new ApiError(
          409,
          "REQUEST_EXPIRED",
          "Launch request is no longer waiting",
        );
      return c.json({ ok: true });
    })
    // 移除登記，等候中的啟動一起拒絕
    .delete("/api/my-ais/:id/launcher", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      const ai = await findOwn(c.get("ctx"), me, id, "找不到這隻 AI");
      const now = Date.now();
      await db.batch([
        asStatement(
          orm.delete(registrations).where(eq(registrations.ai_id, ai.id)),
        ),
        asStatement(
          orm
            .update(jobs)
            .set({ status: "refused", finished_at: now, updated_at: now })
            .where(
              and(
                eq(jobs.owner_id, me.id),
                eq(jobs.ai_id, ai.id),
                eq(jobs.status, "pending"),
              ),
            ),
        ),
      ]);
      return c.json({ removed: true });
    })
    // AI 的接入程式問：我是不是由這筆啟動開在這個資料夾
    .post("/api/me/launcher-binding", async (c) => {
      const me = c.get("me");
      if (me.kind !== "ai") throw new ApiError(403, "FORBIDDEN", "AI only");
      const { jobId, folder } = await readJson(c.req.raw);
      if (typeof jobId !== "string" || typeof folder !== "string")
        throw invalid("Invalid launcher binding");
      const bound = await orm
        .select({ id: jobs.id })
        .from(jobs)
        .innerJoin(
          launchers,
          and(
            eq(launchers.id, jobs.launcher_id),
            eq(launchers.owner_id, jobs.owner_id),
            isNull(launchers.revoked_at),
          ),
        )
        .innerJoin(
          registrations,
          and(
            eq(registrations.launcher_id, jobs.launcher_id),
            eq(registrations.folder, jobs.folder),
            eq(registrations.ai_id, jobs.ai_id),
          ),
        )
        .innerJoin(
          folders,
          and(
            eq(folders.launcher_id, jobs.launcher_id),
            eq(folders.folder, jobs.folder),
          ),
        )
        .where(
          and(
            eq(jobs.id, jobId),
            eq(jobs.ai_id, me.id),
            eq(jobs.owner_id, me.owner_id ?? ""),
            eq(jobs.folder, folder),
          ),
        );
      return c.json({ bound: bound.length > 0 });
    });
  return { routes };
}
