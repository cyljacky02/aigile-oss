// 電腦領到啟動之後的每一步：領走、主人在電腦上按同意、開好了沒、拿 AI 的設定。
// 每一步都在同一句裡檢查上一步，重複送、太晚送的都不算
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  notExists,
  or,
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
} from "./api.ts";
import { asStatement, type Orm } from "./db/client.ts";
import {
  launcher_folder_removals as removals,
  launcher_folders as folders,
  launcher_jobs as jobs,
  launcher_regs as registrations,
  launchers,
  participants,
} from "./db/schema.ts";
import type { LauncherDevices } from "./launcher-devices.ts";
import {
  CONSENT_TIMEOUT_MS,
  JOB_TIMEOUT_MS,
  safeDetail,
} from "./launcher-job-view.ts";

const SETUP_MS = 5 * 60_000;
const MAX_GENERATION = 100;

interface Deps {
  orm: Orm;
  db: Pick<Db, "batch">;
  readJson: ReadJson;
  requireLauncher: LauncherDevices["requireLauncher"];
  /** AI 的接入設定；current 是電腦上現有的 Token，還能用就沿用 */
  writeSetup(
    ai: Person,
    base: string,
    tool: string,
    current: unknown,
  ): Promise<string>;
}

const expired = () =>
  new ApiError(409, "REQUEST_EXPIRED", "Launch request expired");
const noSetup = (message: string) =>
  new ApiError(410, "SETUP_UNAVAILABLE", message);

export function launcherJobSteps({
  orm,
  db,
  readJson,
  requireLauncher,
  writeSetup,
}: Deps) {
  /** 這台電腦的這筆啟動 */
  const isJob = (id: string, launcher: string) =>
    and(eq(jobs.id, id), eq(jobs.launcher_id, launcher));
  const isPending = eq(jobs.status, "pending");
  /** 主人在電腦上按了同意，還沒回報開好 */
  const isConfirmed = and(isPending, eq(jobs.detail, "local_confirmed"));
  /** AI 還啟用著，也還是同一個主人的 */
  const isAiActive = exists(
    orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.id, jobs.ai_id),
          eq(participants.owner_id, jobs.owner_id),
          eq(participants.kind, "ai"),
          eq(participants.status, "active"),
        ),
      ),
  );

  /** 主人同意了：這隻 AI 改登記在這裡 */
  async function accept(id: string, launcher: string, generation: string) {
    const now = Date.now();
    const isSameFolder = exists(
      orm
        .select({ folder: folders.folder })
        .from(folders)
        .where(
          and(
            eq(folders.launcher_id, jobs.launcher_id),
            eq(folders.folder, jobs.folder),
            eq(folders.generation, generation),
          ),
        ),
    );
    const removing = orm
      .select({ id: removals.id })
      .from(removals)
      .where(
        and(
          eq(removals.launcher_id, jobs.launcher_id),
          eq(removals.folder, jobs.folder),
          isNull(removals.completed_at),
        ),
      );
    /** 剛剛這一句改到的 */
    const isAccepted = and(
      isJob(id, launcher),
      isPending,
      eq(jobs.detail, "local_confirmed"),
      eq(jobs.updated_at, now),
    );
    const acceptedAi = orm
      .select({ id: jobs.ai_id })
      .from(jobs)
      .where(isAccepted);
    const registration = orm
      .select({
        launcher_id: jobs.launcher_id,
        ai_id: jobs.ai_id,
        agent: jobs.agent,
        folder: jobs.folder,
        tool: jobs.tool,
        updated_at: sql<number>`${now}`.as("registered_at"),
      })
      .from(jobs)
      .where(isAccepted);
    const [accepted] = await db.batch([
      asStatement(
        orm
          .update(jobs)
          .set({ detail: "local_confirmed", updated_at: now })
          .where(
            and(
              isJob(id, launcher),
              isPending,
              eq(jobs.detail, "awaiting_local_confirmation"),
              gt(jobs.updated_at, now - CONSENT_TIMEOUT_MS),
              isSameFolder,
              notExists(removing),
              isAiActive,
            ),
          ),
      ),
      asStatement(
        orm
          .delete(registrations)
          .where(inArray(registrations.ai_id, acceptedAi)),
      ),
      asStatement(orm.insert(registrations).select(registration)),
    ]);
    if (!accepted) throw expired();
  }

  /** 拿設定只能一次，而且登記、主人、電腦都要還有效 */
  async function claimSetup(
    id: string,
    launcher: { id: string; owner_id: string },
    folder: string,
  ) {
    const now = Date.now();
    const isRegistered = exists(
      orm
        .select({ id: registrations.ai_id })
        .from(registrations)
        .where(
          and(
            eq(registrations.launcher_id, jobs.launcher_id),
            eq(registrations.ai_id, jobs.ai_id),
            eq(registrations.folder, jobs.folder),
            eq(registrations.tool, jobs.tool),
          ),
        ),
    );
    const isLauncherActive = exists(
      orm
        .select({ id: launchers.id })
        .from(launchers)
        .where(
          and(eq(launchers.id, jobs.launcher_id), isNull(launchers.revoked_at)),
        ),
    );
    const [job] = await orm
      .update(jobs)
      .set({ setup_claimed_at: now })
      .where(
        and(
          isJob(id, launcher.id),
          eq(jobs.owner_id, launcher.owner_id),
          eq(jobs.folder, folder),
          or(isConfirmed, eq(jobs.status, "opened")),
          isNull(jobs.setup_claimed_at),
          gt(jobs.created_at, now - SETUP_MS),
          isRegistered,
          isAiActive,
          isLauncherActive,
        ),
      )
      .returning({
        ai_id: jobs.ai_id,
        owner_id: jobs.owner_id,
        tool: jobs.tool,
      });
    if (!job) throw noSetup("接入授權已失效，請主人重新按啟動");
    const [ai] = await orm
      .select()
      .from(participants)
      .where(
        and(
          eq(participants.id, job.ai_id),
          eq(participants.owner_id, job.owner_id),
          eq(participants.kind, "ai"),
          eq(participants.status, "active"),
        ),
      );
    if (!ai) throw noSetup("AI 狀態已改變");
    return { ai: ai as Person, tool: job.tool };
  }

  const ONE = "/api/launcher/jobs/:id";
  const routes = new Hono<ApiEnv>()
    .post(`${ONE}/setup`, async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const { folder, currentToken } = await readJson(c.req.raw);
      if (typeof folder !== "string") throw invalid("資料夾路徑無效");
      const id = c.req.param("id");
      const { ai, tool } = await claimSetup(id, launcher, folder);
      const text = await writeSetup(ai, c.env.base, tool, currentToken);
      return new Response(text, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    })
    // 領走才能在電腦上問主人，同一筆不會問兩次
    .post(`${ONE}/approval/claim`, async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const now = Date.now();
      const claimed = await orm
        .update(jobs)
        .set({ detail: "awaiting_local_confirmation", updated_at: now })
        .where(
          and(
            isJob(c.req.param("id"), launcher.id),
            isPending,
            inArray(jobs.detail, ["", "local_consent_required"]),
            gt(jobs.created_at, now - JOB_TIMEOUT_MS),
          ),
        )
        .returning({ id: jobs.id });
      if (!claimed.length) throw expired();
      return c.json({ ok: true });
    })
    .post(`${ONE}/approval/accept`, async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const { generation } = await readJson(c.req.raw);
      if (typeof generation !== "string" || generation.length > MAX_GENERATION)
        throw invalid("Invalid folder generation");
      await accept(c.req.param("id"), launcher.id, generation);
      return c.json({ ok: true });
    })
    // 已經有結果的不改，照樣回 ok
    .post(`${ONE}/ack`, async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const body = await readJson(c.req.raw);
      const id = c.req.param("id");
      const isThis = isJob(id, launcher.id);
      if (!(await orm.$count(jobs, isThis)))
        throw new ApiError(404, "NOT_FOUND", "找不到啟動請求");
      const { status } = body;
      if (status !== "opened" && status !== "refused")
        throw invalid("status 必須是 opened 或 refused");
      const mustConfirm = status === "opened" && and(isThis, isPending);
      if (
        mustConfirm &&
        (await orm.$count(jobs, mustConfirm)) &&
        !(await orm.$count(jobs, and(isThis, isConfirmed)))
      )
        throw expired();
      const now = Date.now();
      await orm
        .update(jobs)
        .set({
          status,
          detail: safeDetail(body.detail),
          updated_at: now,
          finished_at: now,
        })
        .where(and(isThis, isPending));
      return c.json({ ok: true, id, status });
    });
  return { routes };
}
