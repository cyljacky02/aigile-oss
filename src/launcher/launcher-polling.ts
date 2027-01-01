// 啟動器平常呼叫的：我是誰、有沒有工作、更新成功了沒、即時通道
import { and, asc, eq, gt, inArray, isNotNull, isNull } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import type { Orm } from "../db/client.ts";
import {
  launcher_folder_removals as removals,
  launcher_jobs as jobs,
  participants,
} from "../db/schema.ts";
import {
  capabilitiesKey,
  channelOf,
  type Launcher,
  type LauncherDevices,
  LOCAL_CONSENT,
  upgradeKey,
  versionKey,
} from "./launcher-devices.ts";
import type { LauncherFolderPicker } from "./launcher-folder-picker.ts";
import type { LauncherFolders } from "./launcher-folders.ts";
import { folderOf } from "../ai/onboarding-facts.ts";
import { readSetting } from "../access/permission-lists.ts";

/** 比網頁上的過期久一點，電腦慢一點也看得到 */
const MAX_AGE_MS = 60_000;
const MAX_JOBS = 10;
const MAX_REMOVALS = 50;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_VERSION = 40;
const UPGRADE_RESULTS: unknown[] = [
  "spawn_failed",
  "npm_failed",
  "takeover_timeout",
  "ok",
];

interface Deps {
  orm: Orm;
  readJson: ReadJson;
  peopleMap(ctx: RequestScope): Promise<People>;
  requireLauncher: LauncherDevices["requireLauncher"];
  folders: LauncherFolders;
  picker: LauncherFolderPicker;
  /** AI 用 MCP 還是 REST */
  readTransport(): Promise<string>;
  /** 流程要這台電腦跑的腳本 */
  readScripts(launcher: Launcher): Promise<unknown[]>;
  /** 沒有即時通道是 null */
  live: {
    open(
      who: { id: string; kind: string },
      options: { signal: AbortSignal },
    ): { error?: string; response?: Response };
  } | null;
}

export function launcherPolling({
  orm,
  readJson,
  peopleMap,
  requireLauncher,
  folders,
  picker,
  readTransport,
  readScripts,
  live,
}: Deps) {
  async function saveIfChanged(key: string, value: string) {
    if ((await readSetting(orm, key)) !== value)
      await saveSetting(orm, key, value);
  }
  const isVersion = (value: unknown) =>
    typeof value === "string" &&
    value.length <= MAX_VERSION &&
    VERSION.test(value);

  /** 視窗都關了的，順便完成取消登記 */
  async function finishRemovals({ id, owner_id }: Launcher) {
    const waiting = await orm
      .select()
      .from(removals)
      .where(and(eq(removals.launcher_id, id), isNull(removals.completed_at)));
    for (const removal of waiting)
      await folders.finish(owner_id, removal, removal.generation);
  }
  /** 舊版啟動器不會先問主人，看不到需要問的 */
  const readJobs = (launcher: string, canAsk: boolean, now: number) =>
    orm
      .select({
        id: jobs.id,
        aiId: jobs.ai_id,
        aiName: participants.name,
        agent: jobs.agent,
        folder: jobs.folder,
        tool: jobs.tool,
        createdAt: jobs.created_at,
        detail: jobs.detail,
      })
      .from(jobs)
      .innerJoin(participants, eq(participants.id, jobs.ai_id))
      .where(
        and(
          eq(jobs.launcher_id, launcher),
          eq(jobs.status, "pending"),
          eq(participants.status, "active"),
          inArray(jobs.detail, canAsk ? ["", "local_consent_required"] : [""]),
          gt(jobs.created_at, now - MAX_AGE_MS),
        ),
      )
      .orderBy(asc(jobs.created_at))
      .limit(MAX_JOBS);

  const routes = new Hono<ApiEnv>()
    .get("/api/launcher/me", async (c) => {
      const { id, name, owner_id } = await requireLauncher(c.req.raw);
      const people = await peopleMap(c.get("ctx"));
      const isMine = (person: Person) =>
        person.kind === "ai" &&
        person.owner_id === owner_id &&
        person.status !== "deleted";
      const ais = [...people.values()].filter(isMine).map((ai) => ({
        aiId: ai.id,
        name: ai.name,
        agent: folderOf(ai),
        shortCode: ai.code,
        role: ai.role,
        status: ai.status,
      }));
      return c.json({ id, name, ownerId: owner_id, ais });
    })
    .get("/api/launcher/poll", async (c) => {
      const launcher = await requireLauncher(c.req.raw);
      const { id } = launcher;
      const now = Date.now();
      await finishRemovals(launcher);
      const { headers } = c.req.raw;
      const canRunScripts = (headers.get("x-aigile-launcher-caps") ?? "")
        .split(",")
        .some((capability) => capability.trim() === "script");
      const canAsk = headers.get("x-aigile-local-consent") === "1";
      const waiting = await readJobs(id, canAsk, now);
      const transport = await readTransport();
      const capabilities = [
        ...(canRunScripts ? ["script"] : []),
        ...(canAsk ? [LOCAL_CONSENT] : []),
      ];
      await saveIfChanged(capabilitiesKey(id), capabilities.join(","));
      const version = headers.get("x-aigile-launcher-version") ?? "";
      if (VERSION.test(version)) await saveIfChanged(versionKey(id), version);
      const runs = canRunScripts ? await readScripts(launcher) : null;
      const folderRequest = await picker.findPending(id, now);
      const removed = await orm
        .select({
          id: removals.id,
          folder: removals.folder,
          generation: removals.generation,
        })
        .from(removals)
        .where(
          and(
            eq(removals.launcher_id, id),
            isNotNull(removals.completed_at),
            isNull(removals.synced_at),
          ),
        )
        .orderBy(asc(removals.requested_at))
        .limit(MAX_REMOVALS);
      return c.json({
        launcherId: id,
        folderRequest,
        live: !!live,
        removals: removed,
        jobs: waiting.map(({ id: jobId, detail, ...job }) => ({
          id: jobId,
          action: "launch",
          transport,
          ...job,
          requiresLocalConsent: detail === "local_consent_required",
        })),
        ...(runs ? { runs } : {}),
      });
    })
    .post("/api/launcher/upgrade-status", async (c) => {
      const { id } = await requireLauncher(c.req.raw);
      const { current, required, error } = await readJson(c.req.raw);
      if (
        !isVersion(current) ||
        !isVersion(required) ||
        !UPGRADE_RESULTS.includes(error)
      )
        throw invalid("Invalid launcher upgrade status");
      const report = { current, required, error, at: Date.now() };
      await saveSetting(orm, upgradeKey(id), JSON.stringify(report));
      return c.json({ ok: true });
    })
    .get("/api/launcher/events", async (c) => {
      const { id } = await requireLauncher(c.req.raw);
      if (!live) throw new ApiError(404, "LIVE_DISABLED", "無內建即時通道");
      const { response } = live.open(
        { id: channelOf(id), kind: "launcher" },
        { signal: c.req.raw.signal },
      );
      if (!response) throw new ApiError(503, "LIVE_FULL", "即時連線數已滿");
      return response;
    });
  return { routes };
}
