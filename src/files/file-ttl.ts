// 訊息附件保存多久：平台有預設，工作區可以另外設。只影響之後上傳的檔，到期時間在上傳時就寫進 files.expires_at
import { Hono } from "hono";
import {
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Viewer,
} from "../api.ts";

const CHOICES = [1, 6, 24, 72, 168, 720]; // 1、6、24 小時，3、7、30 天
const DEFAULT_HOURS = 24;
const MAX_LOG = 20;
const PLATFORM = "file_ttl"; // app_settings
const keyOf = (workspace: string) => `file_ttl_ws:${workspace}`;

interface Change {
  at: string;
  by: string;
  byName: string;
  from: number | null;
  to: number | null;
}
/** 存在 app_settings 的樣子 */
interface Saved {
  hours: number | null;
  log: Change[];
}
interface Platform {
  hours: number;
  /** 有沒有在網頁改過；沒有就用主機設定 */
  set: boolean;
  log: Change[];
}
interface Workspace {
  platform: Platform;
  /** null：照平台預設 */
  hours: number | null;
  log: Change[];
}
interface Deps {
  /** 主機的 FILE_TTL_HOURS；沒設是 null */
  hostHours: number | null;
  readJson: ReadJson;
  nowIso(): string;
  getJson(key: string): Promise<unknown>;
  setJson(key: string, value: unknown): Promise<unknown>;
  workspaceOf(person: Person): string;
  isPlatformAdmin(me: Viewer): boolean;
  isWorkspaceAdmin(me: Viewer): boolean;
  requireAdmin(ctx: RequestScope, me: Viewer, action: string): Promise<unknown>;
}

const isChoice = (hours: unknown): hours is number =>
  CHOICES.some((choice) => choice === hours);

export function fileTtl({
  hostHours,
  readJson,
  nowIso,
  getJson,
  setJson,
  workspaceOf,
  isPlatformAdmin,
  isWorkspaceAdmin,
  requireAdmin,
}: Deps) {
  const defaultHours = hostHours ?? DEFAULT_HOURS;
  async function readSaved(key: string) {
    const saved = (await getJson(key)) as Partial<Saved> | null;
    return {
      hours: isChoice(saved?.hours) ? saved.hours : null,
      log: Array.isArray(saved?.log) ? saved.log : [],
    };
  }
  async function readPlatform(): Promise<Platform> {
    const { hours, log } = await readSaved(PLATFORM);
    return { hours: hours ?? defaultHours, set: hours !== null, log };
  }
  const readWorkspace = async (workspace: string): Promise<Workspace> => ({
    platform: await readPlatform(),
    ...(await readSaved(keyOf(workspace))),
  });
  /** 這個工作區現在上傳的檔保存幾小時 */
  async function hoursFor(workspace: string) {
    const { hours, platform } = await readWorkspace(workspace);
    return hours ?? platform.hours;
  }

  const addLog = (
    me: Person,
    { hours: from, log }: Saved,
    to: number | null,
  ): Change[] =>
    [{ at: nowIso(), by: me.id, byName: me.name, from, to }, ...log].slice(
      0,
      MAX_LOG,
    );
  /** 平台預設改成這個時要存的值；沒有變是 null */
  function platformChange(me: Person, hours: unknown, current: Platform) {
    if (!isChoice(hours))
      throw invalid(`fileTtlHours 只能是 ${CHOICES.join("、")}（小時）`);
    return current.hours === hours
      ? null
      : { hours, log: addLog(me, current, hours) };
  }
  async function setPlatform(me: Person, hours: unknown): Promise<Platform> {
    const current = await readPlatform();
    const next = platformChange(me, hours, current);
    if (!next) return current;
    await setJson(PLATFORM, next);
    return { ...next, set: true };
  }

  const platformView = ({ hours, set, log }: Platform, isAdmin: boolean) => ({
    hours,
    defaultHours,
    choices: CHOICES,
    ...(isAdmin ? { custom: set, envHours: hostHours, log } : {}),
  });
  /** isLegacy：舊網頁不帶工作區，設的是平台預設 */
  const workspaceView = (
    { platform, hours, log }: Workspace,
    isAdmin: boolean,
    isLegacy: boolean,
  ) => ({
    ...platformView(platform, isLegacy && isAdmin),
    hours: hours ?? platform.hours,
    defaultHours: isLegacy ? defaultHours : platform.hours,
    workspaceHours: hours,
    ...(isAdmin && !isLegacy ? { custom: hours !== null, log } : {}),
  });

  const routes = new Hono<ApiEnv>()
    .get("/api/file-ttl", async (c) => {
      const me = c.get("me");
      const workspace = workspaceOf(me);
      const isDefault = workspace === "default";
      return c.json(
        workspaceView(
          await readWorkspace(workspace),
          isWorkspaceAdmin(me) || (isDefault && isPlatformAdmin(me)),
          isDefault && !c.req.raw.headers.has("X-Aigile-Workspace"),
        ),
      );
    })
    .put("/api/file-ttl", async (c) => {
      const me = c.get("me");
      await requireAdmin(c.get("ctx"), me, "設定訊息附件保存時間");
      const { hours } = await readJson(c.req.raw);
      const workspace = workspaceOf(me);
      if (
        !c.req.raw.headers.has("X-Aigile-Workspace") &&
        workspace === "default" &&
        isPlatformAdmin(me)
      ) {
        await setPlatform(me, hours);
        return c.json(
          workspaceView(await readWorkspace(workspace), true, true),
        );
      }
      if (hours !== null && !isChoice(hours))
        throw invalid(`hours 只能是 ${CHOICES.join("、")}（小時）或 null`);
      const current = await readWorkspace(workspace);
      if (current.hours === hours)
        return c.json(workspaceView(current, true, false));
      const next = { hours, log: addLog(me, current, hours) };
      await setJson(keyOf(workspace), next);
      return c.json(workspaceView({ ...current, ...next }, true, false));
    });
  return {
    routes,
    hoursFor,
    readPlatform,
    setPlatform,
    platformChange,
    platformView,
  };
}
export type FileTtl = ReturnType<typeof fileTtl>;
