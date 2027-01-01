// 「我的 AI」頁看到的：我的電腦、上面的資料夾和 AI、每隻 AI 的啟動狀況、最近的啟動紀錄
import {
  and,
  desc,
  eq,
  getColumns,
  isNull,
  lt,
  notInArray,
  or,
} from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { anyOf, type Orm } from "../db/client.ts";
import {
  app_settings,
  launcher_folder_removals as removals,
  launcher_folders,
  launcher_jobs,
  launcher_regs,
  launchers as saved,
} from "../db/schema.ts";
import {
  capabilitiesKey,
  isActiveOf,
  isLauncherOnline,
  type Launcher,
  upgradeKey,
  versionKey,
} from "./launcher-devices.ts";
import {
  CONSENT_TIMEOUT_MS,
  isLate,
  iso,
  isoOrNull,
  isWaiting,
  isWindowOpen,
  type Job,
  JOB_TIMEOUT_MS,
  lastClosedOf,
  pendingView,
  safeDetail,
  stoppedView,
  TIMED_OUT,
  windowView,
} from "./launcher-job-view.ts";
import { folderOf } from "../ai/onboarding-facts.ts";

const MAX_LOGS = 20;

/** 啟動器回報的更新結果 */
interface Upgrade {
  error?: string;
  current?: string;
}
interface Deps {
  orm: Orm;
  requireHuman(me: Person): void;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 這個站自己提供啟動器的安裝檔 */
  hasLocalPackage: boolean;
}

function parseUpgrade(value: string | undefined): Upgrade | null {
  try {
    return JSON.parse(value || "null") as Upgrade | null;
  } catch {
    return null;
  }
}
/** 每個 key 的第一筆 */
function firstBy(jobs: Job[], keyOf: (job: Job) => string) {
  const found = new Map<string, Job>();
  for (const job of jobs)
    if (!found.has(keyOf(job))) found.set(keyOf(job), job);
  return found;
}

export function launcherState({
  orm,
  requireHuman,
  peopleMap,
  hasLocalPackage,
}: Deps) {
  /** 他的啟動太久沒動靜的，寫成過期。跟 isLate 是同樣的條件 */
  async function expire(owner: string, now: number) {
    const { status, detail, created_at, updated_at } = launcher_jobs;
    const cutoff = now - JOB_TIMEOUT_MS;
    const isLatePending = or(
      and(
        eq(detail, "awaiting_local_confirmation"),
        lt(updated_at, now - CONSENT_TIMEOUT_MS),
      ),
      and(eq(detail, "local_confirmed"), lt(updated_at, cutoff)),
      and(
        notInArray(detail, ["awaiting_local_confirmation", "local_confirmed"]),
        lt(created_at, cutoff),
      ),
    );
    await orm
      .update(launcher_jobs)
      .set({
        status: "timeout",
        detail: TIMED_OUT,
        updated_at: now,
        finished_at: now,
      })
      .where(
        and(
          eq(launcher_jobs.owner_id, owner),
          or(
            and(eq(status, "pending"), isLatePending),
            and(
              eq(status, "opened"),
              isNull(launcher_jobs.setup_claimed_at),
              lt(created_at, cutoff),
            ),
          ),
        ),
      );
  }

  /** 新的在前 */
  async function readJobs(owner: string, now: number) {
    const jobs = await orm
      .select()
      .from(launcher_jobs)
      .where(eq(launcher_jobs.owner_id, owner))
      .orderBy(desc(launcher_jobs.created_at));
    const late = jobs.filter((job) => isLate(job, now));
    if (late.length) await expire(owner, now);
    for (const job of late)
      Object.assign(job, {
        status: "timeout",
        detail: TIMED_OUT,
        finished_at: now,
      });
    return jobs;
  }
  const readRegistrations = (owner: string) =>
    orm
      .select(getColumns(launcher_regs))
      .from(launcher_regs)
      .innerJoin(saved, eq(saved.id, launcher_regs.launcher_id))
      .where(isActiveOf(owner))
      .orderBy(desc(launcher_regs.updated_at));
  /** 有沒有取消到一半的 */
  const readFolders = (owner: string) =>
    orm
      .select({ ...getColumns(launcher_folders), removalId: removals.id })
      .from(launcher_folders)
      .innerJoin(saved, eq(saved.id, launcher_folders.launcher_id))
      .leftJoin(
        removals,
        and(
          eq(removals.launcher_id, launcher_folders.launcher_id),
          eq(removals.folder, launcher_folders.folder),
          eq(removals.generation, launcher_folders.generation),
          isNull(removals.completed_at),
        ),
      )
      .where(isActiveOf(owner))
      .orderBy(launcher_folders.folder);
  async function readReports(launchers: Launcher[]) {
    const keys = launchers.flatMap(({ id }) => [
      capabilitiesKey(id),
      versionKey(id),
      upgradeKey(id),
    ]);
    const rows = await orm
      .select()
      .from(app_settings)
      .where(anyOf(app_settings.key, keys));
    const values = new Map(rows.map(({ key, value }) => [key, value]));
    return (id: string) => {
      const upgrade = parseUpgrade(values.get(upgradeKey(id)));
      return {
        capabilities: (values.get(capabilitiesKey(id)) ?? "")
          .split(",")
          .filter(Boolean),
        version: values.get(versionKey(id)) || upgrade?.current || null,
        failure: upgrade?.error === "ok" ? null : upgrade,
      };
    };
  }

  async function read(ctx: RequestScope, me: Person) {
    const now = Date.now();
    const [people, all, registered, folders, jobs] = await Promise.all([
      peopleMap(ctx),
      orm
        .select()
        .from(saved)
        .where(eq(saved.owner_id, me.id))
        .orderBy(desc(saved.created_at)),
      readRegistrations(me.id),
      readFolders(me.id),
      readJobs(me.id, now),
    ]);
    const launchers = all.filter(({ revoked_at }) => revoked_at === null);
    const active = new Map(launchers.map((each) => [each.id, each]));
    const reportOf = await readReports(launchers);
    const mine = [...people.values()].filter(
      ({ kind, owner_id, status }) =>
        kind === "ai" && owner_id === me.id && status !== "deleted",
    );
    const names = new Map(mine.map(({ id, name }) => [id, name]));
    const registrations = registered.filter(({ ai_id }) => names.has(ai_id));

    const windows = jobs.filter(isWindowOpen);
    const started = jobs.filter(
      ({ status }) => status === "opened" || status === "pending",
    );
    const lastRun = firstBy(started, ({ ai_id }) => ai_id);
    const lastUsed = firstBy(
      jobs.filter(({ status }) => status === "opened"),
      ({ launcher_id, folder }) => `${launcher_id}\n${folder}`,
    );
    const pending = firstBy(jobs.filter(isWaiting), ({ ai_id }) => ai_id);
    /** 關掉之後沒有再啟動的 */
    const closed = jobs.filter(
      ({ ai_id, created_at, window_closed_at }) =>
        window_closed_at !== null &&
        (lastRun.get(ai_id)?.created_at ?? 0) <= created_at,
    );

    const registrationView = (registration: (typeof registrations)[number]) => {
      const { launcher_id, ai_id, agent, folder, tool } = registration;
      const isHere = (job: Job) =>
        job.launcher_id === launcher_id &&
        job.folder === folder &&
        job.ai_id === ai_id;
      const open = windows.filter(isHere);
      return {
        aiId: ai_id,
        name: names.get(ai_id),
        agent,
        folder,
        tool,
        running: open.length > 0,
        canStop: open.length > 0 && open.every((job) => !!job.stop_hash),
        sessionIds: open.map(({ id }) => id),
        windowClosed: closed.some(isHere),
      };
    };
    function launcherView(launcher: Launcher) {
      const { id, name, platform, last_seen_at, created_at } = launcher;
      const isHere = (item: { launcher_id: string }) => item.launcher_id === id;
      const report = reportOf(id);
      const here = folders.filter(isHere);
      return {
        id,
        name,
        platform,
        capabilities: report.capabilities,
        launcherVersion: report.version,
        upgradeFailure: report.failure,
        online: isLauncherOnline(launcher, now),
        lastSeenAt: isoOrNull(last_seen_at),
        createdAt: iso(created_at),
        ais: registrations.filter(isHere).map(registrationView),
        openSessions: windows.filter(isHere).map((job) => ({
          sessionId: job.id,
          aiId: job.ai_id,
          folder: job.folder,
          name: people.get(job.ai_id)?.name || job.ai_id,
        })),
        folderUsage: here.map(({ folder, generation, removalId }) => ({
          folder,
          generation,
          removalId,
          lastUsedAt: isoOrNull(lastUsed.get(`${id}\n${folder}`)?.created_at),
        })),
        folders: here.map(({ folder }) => folder),
      };
    }
    function aiView(ai: Person) {
      const isMine = ({ ai_id }: { ai_id: string }) => ai_id === ai.id;
      const registration = registrations.find(isMine);
      const launcher = active.get(registration?.launcher_id ?? "");
      const own = jobs.filter(isMine);
      const open = windows.filter(isMine);
      const waiting = pending.get(ai.id);
      // 電腦在線才算執行中：重開機之後，舊的視窗不算
      const running = open.filter(({ launcher_id }) =>
        isLauncherOnline(active.get(launcher_id), now),
      );
      const window = windowView(open, active, now);
      let stopped: Job | undefined;
      for (const job of closed.filter(isMine))
        if (
          job.wrap_requested_at &&
          (job.window_closed_at ?? 0) > (stopped?.window_closed_at ?? 0)
        )
          stopped = job;
      return {
        registered: !!launcher,
        launcherId: launcher?.id ?? null,
        launcherName: launcher?.name ?? "",
        launcherOnline: isLauncherOnline(launcher, now),
        launcherLastSeenAt: isoOrNull(launcher?.last_seen_at),
        upgradeFailure: launcher ? reportOf(launcher.id).failure : null,
        folder: registration?.folder ?? "",
        tool: registration?.tool ?? "",
        agent: registration?.agent || folderOf(ai),
        pendingJob: waiting ? pendingView(waiting) : null,
        running: running.length > 0,
        window,
        stopped: window ? null : stoppedView(stopped),
        lastClosed: lastClosedOf(own),
        computerRemoved:
          !registration && own.some((job) => !active.has(job.launcher_id)),
        runningSince: running.length
          ? iso(Math.min(...running.map(({ created_at }) => created_at)))
          : null,
      };
    }
    /** 停用過的電腦，紀錄上也要有名稱 */
    const launcherNames = new Map(all.map(({ id, name }) => [id, name]));
    function logView(job: Job) {
      const ai = people.get(job.ai_id);
      const isConnected =
        !!job.setup_claimed_at &&
        !job.window_closed_at &&
        (ai?.last_seen_at ?? 0) > job.created_at;
      return {
        id: job.id,
        aiId: job.ai_id,
        aiName: ai?.name || job.agent,
        launcherId: job.launcher_id,
        launcherName: launcherNames.get(job.launcher_id) || "電腦",
        status: job.status,
        detail: safeDetail(job.detail),
        createdAt: iso(job.created_at),
        finishedAt: isoOrNull(job.finished_at),
        setupClaimed: !!job.setup_claimed_at,
        windowClosed: !!job.window_closed_at,
        connected: isConnected,
      };
    }
    return {
      localLauncherPackage: hasLocalPackage,
      launchers: launchers.map(launcherView),
      ais: Object.fromEntries(mine.map((ai) => [ai.id, aiView(ai)])),
      logs: jobs.slice(0, MAX_LOGS).map(logView),
    };
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/launcher", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await read(c.get("ctx"), me));
    })
    .get("/api/launcher/jobs/:id", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      await expire(me.id, Date.now());
      const [job] = await orm
        .select()
        .from(launcher_jobs)
        .where(
          and(
            eq(launcher_jobs.id, c.req.param("id")),
            eq(launcher_jobs.owner_id, me.id),
          ),
        );
      if (!job) throw new ApiError(404, "NOT_FOUND", "找不到啟動請求");
      return c.json({
        id: job.id,
        aiId: job.ai_id,
        launcherId: job.launcher_id,
        status: job.status,
        detail: safeDetail(job.detail),
        createdAt: iso(job.created_at),
        finishedAt: isoOrNull(job.finished_at),
      });
    });
  return { routes, read, expire };
}
export type LauncherState = ReturnType<typeof launcherState>;
