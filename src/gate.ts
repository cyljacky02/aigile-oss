// 每支 API 執行前後共用的一關。順序有意義：前面擋下的，後面就不檢查。
// 認出是哪一支 → 寫入排進交易 → 你是誰、在哪個工作區 → 還原備份中 → 專案隔離 → 唯讀 → 預設密碼 → 執行 → 通知
import { eq } from "drizzle-orm";
import type { Context, MiddlewareHandler, Next } from "hono";
import { matchedRoutes } from "hono/route";
import {
  ApiError,
  type ApiEnv,
  invalid,
  type Person,
  type RequestScope,
  type Viewer,
} from "./api.ts";
import type { Orm } from "./db/client.ts";
import { app_settings, cards, type projects } from "./db/schema.ts";
import * as rules from "./gate-rules.ts";
import { mustChangeKey } from "./people/new-people.ts";
import { normUsername } from "./login/password.ts";
import {
  hideProjects,
  JSON_HEADERS,
  markUntrusted,
  type Timing,
} from "./responses.ts";
import { keepSoFar } from "./request-transaction.ts";

type Project = typeof projects.$inferSelect;
type Scope = RequestScope & { viewer?: Actor | null };
/** 通過驗證、選好工作區的人 */
export interface Actor extends Viewer {
  /** 是發出這個請求的人；成員表裡的人沒有這個標記 */
  isViewer?: true;
  /** 網頁正開著、他有管理權但沒加入的專案 */
  also?: string | null;
  mustChangeCredentials?: true;
  /** 這次操作的工作區，和他在那裡的角色（預設工作區沒有） */
  selectedWorkspaceId?: string;
  selectedWorkspaceRole?: string;
}
/** 是哪一支 API */
interface Route {
  method: string;
  path: string;
  /** 「方法 路徑」 */
  key: string;
  params: Record<string, string>;
  isOpen: boolean;
  isRead: boolean;
}
/** handler 回應的內容裡，後面要用到的 */
interface Reply {
  changedCard: { id: string; project: string } | null;
  isJson: boolean;
  isDryRun: boolean;
}
export interface GateEnv extends ApiEnv {
  Bindings: ApiEnv["Bindings"] & { url: URL; timing: Timing };
  Variables: ApiEnv["Variables"] & { params: Record<string, string> };
}
type Ctx = Context<GateEnv>;
type Work<Result> = () => Promise<Result>;

interface Deps {
  orm: Orm;
  /** 不用登入；要不要在交易裡跑 */
  optionsOf(route: string, isRead: boolean): { open: boolean; queued: boolean };
  transactions: {
    run<Result>(work: Work<Result>): Promise<Result>;
    /** 有寫入在排隊 */
    busy(): boolean;
  };
  /** 每個請求開始時：載入專案、舊 Token 轉雜湊、建預設管理員 */
  prepare: { loadProjects(): Promise<unknown>; rest(): Promise<unknown> };
  assertKnown(req: Request): Promise<unknown>;
  authenticate(req: Request): Promise<Viewer>;
  /** listOnly：只是要列出工作區，不是成員也可以 */
  selectWorkspace(
    person: Viewer,
    workspace: string | null,
    listOnly: boolean,
  ): Promise<Actor>;
  /** 新舊權限比對，平常關著 */
  compareAccess(me: Actor, path: string): Promise<unknown>;
  workspaces: {
    of(item: Person | Project): string;
    /** 這個部署有開其他工作區 */
    areOn: boolean;
    write<Result>(workspace: string, work: Work<Result>): Promise<Result>;
  };
  restore: {
    current(): Promise<{ by: string; record: string } | null>;
    snapshot(): Promise<string>;
    /** 做到一半資料被還原的話，寫入會失敗 */
    guard<Result>(
      generation: string | null,
      work: Work<Result>,
      record?: string,
    ): Promise<Result>;
  };
  projects: {
    loadLatest(): Promise<unknown>;
    find(id: string): Project | undefined;
    /** 看不到就說找不到 */
    assertVisible(project: Project, me: Actor): void;
    /** 加入的，包含封存的；管理員是全部 */
    joined(me: Actor): string[];
    of(me: Actor): string[];
    /** 有他不在的專案 */
    isPartial(me: Actor): boolean;
  };
  seqOf(card: string): Promise<number | null>;
  assertNotReadOnly(
    me: Actor | null,
    method: string,
    path: string,
  ): Promise<void>;
  hasDefaultAdmin: boolean;
  /** 成員、專案有改的話，讓別台伺服器知道 */
  publishChanges(): Promise<void>;
  /** 沒有即時通道是 null */
  live: {
    card(ctx: Scope, id: string, project: string): Promise<unknown>;
    projects(ctx: Scope, me: Actor): Promise<unknown>;
  } | null;
}

const inRestore = () =>
  new ApiError(503, "RESTORE_IN_PROGRESS", "資料還原中，請稍後再試");
function alsoOf({ headers }: Request) {
  try {
    return decodeURIComponent(headers.get("X-Aigile-Also") ?? "") || null;
  } catch {
    return null;
  }
}

export function gate(deps: Deps): MiddlewareHandler<GateEnv> {
  const { orm, restore, projects, workspaces } = deps;
  const isElsewhere = (me: Actor) => workspaces.of(me) !== "default";

  /** Hono 把 HEAD 當成 GET；這裡照原本的方法找，所以 HEAD 是 404 */
  function routeOf(c: Ctx): Route | null {
    const { method } = c.req.raw;
    if (c.env.url.href.includes("%00")) throw invalid("網址不能有 NUL 字元");
    const path = matchedRoutes(c).find((each) => each.method === method)?.path;
    if (!path) return null;
    const parts = c.env.url.pathname.split("/");
    const params: Record<string, string> = {};
    try {
      for (const [i, name] of path.split("/").entries())
        if (name.startsWith(":"))
          params[name.slice(1)] = decodeURIComponent(parts[i]);
    } catch {
      throw invalid("網址參數編碼不對");
    }
    const key = `${method} ${path}`;
    const isRead = method === "GET";
    const isOpen = deps.optionsOf(key, isRead).open;
    return { method, path, key, params, isOpen, isRead };
  }

  async function identify(c: Ctx, route: Route) {
    if (route.isOpen) return null;
    const req = c.req.raw;
    const me = await deps.selectWorkspace(
      await deps.authenticate(req),
      req.headers.get("X-Aigile-Workspace"),
      route.key === "GET /api/workspaces",
    );
    return Object.assign(me, { isViewer: true as const, also: alsoOf(req) });
  }
  /** 還原備份中：還原的人可以看、可以繼續還原；其他人只能用少數幾支 */
  function assertNotRestoring(
    me: Actor | null,
    { path, isRead }: Route,
    by: string,
  ) {
    const isLogout = path === "/api/auth/logout";
    if (me && !isRead && !rules.isRestorePath(path) && !isLogout)
      throw inRestore();
    const isOther = me ? me.id !== by : !isRead;
    if (isOther && !rules.isOpenDuringRestore(path)) throw inRestore();
  }
  async function assertProject(me: Actor, { path, params }: Route) {
    if (!params.id || !path.startsWith("/api/projects/:id")) return;
    await projects.loadLatest();
    const project = projects.find(params.id);
    if (!project) return; // 各支 API 自己說找不到
    projects.assertVisible(project, me);
    if (!isElsewhere(me)) return;
    if (projects.joined(me).includes(project.id)) return;
    if (rules.JOIN_PATHS.includes(path)) return;
    throw new ApiError(403, "PROJECT_FORBIDDEN", "你不屬於這個專案");
  }
  /** 預設工作區的卡片由各支 API 檢查 */
  async function assertCard(me: Actor, { path, params }: Route) {
    if (!params.id || !path.startsWith("/api/cards/:id")) return;
    if (!isElsewhere(me)) return;
    const seq = await deps.seqOf(params.id);
    const [card] = Number.isSafeInteger(seq)
      ? await orm
          .select({ project: cards.project })
          .from(cards)
          .where(eq(cards.seq, seq as number))
      : [];
    if (!card || !projects.of(me).includes(card.project))
      throw new ApiError(404, "NOT_FOUND", "找不到這張卡片");
  }

  /** 確認過不用改帳號密碼的人 */
  const changed = new Set<string>();
  const waitingFor = (id: string) => eq(app_settings.key, mustChangeKey(id));
  async function assertPasswordChanged(me: Actor, route: Route, req: Request) {
    if (!deps.hasDefaultAdmin || me.kind !== "human" || changed.has(me.id))
      return;
    if (!(await orm.$count(app_settings, waitingFor(me.id)))) {
      changed.add(me.id);
      return;
    }
    me.mustChangeCredentials = true;
    if (!rules.WITH_DEFAULT_PASSWORD.includes(route.key))
      throw new ApiError(
        403,
        "MUST_CHANGE_CREDENTIALS",
        "還在用預設帳號密碼：請先改帳號（不能是 admin）和密碼，才能用其他功能。",
      );
    if (route.key !== rules.CHANGE_PASSWORD) return;
    const body = await req
      .clone()
      .json()
      .catch(() => ({}));
    const username = normUsername(body.username); // 沒帶是沿用 admin，也不行
    if (!username || username === "admin" || !body.newPassword)
      throw invalid("第一次登入要同時改帳號（不能是 admin）和密碼");
  }
  async function forgetDefaultPassword({ id }: Actor) {
    await orm.delete(app_settings).where(waitingFor(id));
    changed.add(id);
  }

  /** 換掉 c.json：每支 API 的回應都經過同樣的處理 */
  function watchReply(c: Ctx, me: Actor | null, { path, isRead }: Route) {
    const reply: Reply = { changedCard: null, isJson: false, isDryRun: false };
    const { timing } = c.env;
    const send = c.json as (...args: unknown[]) => Response;
    const isMarked =
      me?.kind === "ai" && isRead && !rules.TRUSTED_PATHS.includes(path);
    const value = (body: unknown, status?: unknown, headers?: object) => {
      timing.mark("route");
      const { dryRun, cardId, project } = (body ?? {}) as Record<
        string,
        unknown
      >;
      reply.isJson = true;
      reply.isDryRun = dryRun === true;
      if (typeof cardId === "string" && project)
        reply.changedCard = { id: cardId, project: project as string };
      let shown = body;
      if (me && projects.isPartial(me))
        shown = hideProjects(shown, me.id, projects.of(me));
      if (isMarked) shown = markUntrusted(shown);
      const response = send(shown, status, { ...headers, ...JSON_HEADERS });
      timing.mark("json");
      return response;
    };
    Object.defineProperty(c, "json", { value });
    return reply;
  }
  /** 其他工作區的寫入、建工作區，要部署有開才行 */
  function inWorkspace(me: Actor | null, route: Route, next: Next) {
    if (route.key === "POST /api/workspaces")
      return workspaces.write("registry", next);
    if (!me || route.isRead || rules.LOGIN_PATHS.includes(route.path))
      return next();
    return workspaces.write(workspaces.of(me), next);
  }
  async function notify(
    ctx: Scope,
    me: Actor | null,
    { path, isRead }: Route,
    { changedCard, isDryRun }: Reply,
  ) {
    const { live } = deps;
    if (!live || isRead) return;
    if (changedCard)
      await live.card(ctx, changedCard.id, changedCard.project).catch(() => {});
    if (me && !isDryRun && rules.changesProjects(path))
      await live.projects(ctx, me).catch(() => {});
  }

  async function admit(c: Ctx, next: Next, route: Route) {
    const { timing } = c.env;
    const { method, path, isRead } = route;
    const ctx: Scope = { mark: timing.mark };
    const generation = isRead ? null : await restore.snapshot();
    await deps.prepare.loadProjects();
    timing.mark("proj");
    await deps.prepare.rest();
    keepSoFar();

    const me = await identify(c, route);
    ctx.viewer = me;
    if (me) await deps.compareAccess(me, path);
    if (me && isElsewhere(me) && !workspaces.areOn)
      throw new ApiError(404, "NOT_FOUND", "找不到工作區");
    const restoring = await restore.current();
    if (restoring) assertNotRestoring(me, route, restoring.by);
    if (me && isElsewhere(me) && !rules.isInWorkspaces(path))
      throw new ApiError(404, "NOT_FOUND", "這項功能目前僅在預設工作區提供");
    if (me) await assertProject(me, route);
    if (me) await assertCard(me, route);
    await deps.assertNotReadOnly(me, method, path);
    timing.mark("auth");
    if (me) await assertPasswordChanged(me, route, c.req.raw);
    keepSoFar(); // 上線時間、展延的登入

    c.set("params", route.params);
    c.set("me", me as Viewer); // 不用登入的 API 是 null，它們自己知道
    c.set("ctx", ctx);
    const reply = watchReply(c, me, route);
    const work = () => inWorkspace(me, route, next);
    try {
      if (isRead || rules.isRestorePath(path)) await work();
      else await restore.guard(generation, work, restoring?.record);
    } finally {
      await deps.publishChanges();
    }
    if (me?.mustChangeCredentials && route.key === rules.CHANGE_PASSWORD)
      await forgetDefaultPassword(me);
    await notify(ctx, me, route, reply);
    if (!reply.isJson) timing.mark("route");
    try {
      c.res.headers.set("Server-Timing", timing.header());
    } catch {
      // 轉址之類的回應，標頭不能改
    }
  }

  return async (c, next) => {
    const route = routeOf(c);
    if (!route) return c.notFound();
    const work = () => admit(c, next, route);
    if (!deps.optionsOf(route.key, route.isRead).queued) return work();
    // 有人在排隊時，沒登入的請求不能進來占位子
    if (!route.isOpen && deps.transactions.busy())
      await deps.assertKnown(c.req.raw);
    return deps.transactions.run(work);
  };
}
