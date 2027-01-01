// 雲端 AI：由伺服器呼叫模型，不用接任何人的電腦。這裡管建立、換模型、每輪上限；叫醒和執行在 cloud-runs.ts
import { and, asc, desc, eq, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type RequestScope,
} from "../api.ts";
import type { CloudIdentity } from "./cloud-identity.ts";
import type { CloudQueue } from "./cloud-queue.ts";
import { usageOf } from "./cloud-usage.ts";
import { anyOf } from "../db/client.ts";
import { cloud_agents, cloud_runs, model_connections } from "../db/schema.ts";
import type { MasterKey } from "./master-key.ts";
import type { ConnectionDeps } from "./model-connections.ts";
import {
  isPrivate,
  modelsOf,
  type ConnectionStore,
} from "./model-connection-store.ts";
import { labelOf } from "./model-providers.ts";

const DEFAULTS = { maxTools: 20, maxTokens: 50_000 };
const SHOWN_RUNS = 10;

type Body = Record<string, unknown>;
export interface AgentDeps extends ConnectionDeps {
  nameOf(project: string): string;
  newToken(): string;
  /** my-ais.ts 的建立，雲端 AI 只多一筆 cloud_agents */
  createAi(
    ctx: RequestScope,
    me: Person,
    body: Body,
  ): Promise<{ participantId: string; token: string }>;
}
interface Deps extends AgentDeps {
  store: ConnectionStore;
  secrets: MasterKey;
  queue: CloudQueue;
  identity: CloudIdentity;
  moveOld(ctx: RequestScope): Promise<void>;
  leaderNames(
    ctx: RequestScope,
    project: string,
  ): Promise<(string | undefined)[]>;
  kick(base: string): void;
}

function readLimits(body: Body, current = DEFAULTS) {
  const numberOf = (key: keyof typeof DEFAULTS) =>
    body[key] === undefined ? current[key] : Number(body[key]);
  const maxTools = numberOf("maxTools");
  const maxTokens = numberOf("maxTokens");
  if (!Number.isInteger(maxTools) || maxTools < 1 || maxTools > 100)
    throw invalid("每輪工具次數要是 1～100 的整數");
  if (!Number.isInteger(maxTokens) || maxTokens < 1000 || maxTokens > 1_000_000)
    throw invalid("每輪 token 要是 1000～1000000 的整數");
  return { maxTools, maxTokens };
}

export function cloudAgents({
  orm,
  readJson,
  requireHuman,
  peopleMap,
  adminOf,
  projectsOf,
  leadersOf,
  isNear,
  nameOf,
  newToken,
  createAi,
  invalidatePeople,
  store,
  secrets,
  queue,
  identity,
  moveOld,
  leaderNames,
  kick,
}: Deps) {
  const isAdmin = async (ctx: RequestScope, me: Person) =>
    adminOf.is(await peopleMap(ctx), me);
  const leads = async (me: Person, project: string) =>
    (await leadersOf(project)).includes(me.id);
  /** 要在專案裡，而且是負責人或管理員 */
  const canCreateIn = async (me: Person, asAdmin: boolean, project: string) =>
    projectsOf.joined(me).includes(project) &&
    (asAdmin || (await leads(me, project)));

  /** 只能選這個專案、測試過可以用的設定，和勾選過的模型 */
  async function readChoice(body: Body, project: string) {
    const connection = await store.find(String(body.connectionId || ""));
    if (connection?.project !== project)
      throw invalid(
        `請選「${nameOf(project)}」的模型設定（專案 ⚙ › 模型設定）`,
      );
    const { id, name, status, last_test } = connection;
    if (status !== "ok")
      throw invalid(
        `模型設定「${name}」還不能用（${last_test || "還沒測試連線"}）`,
      );
    const model = String(body.model || "").trim();
    if (!modelsOf(connection).includes(model))
      throw invalid(`模型設定「${name}」沒有勾選模型「${model}」`);
    return { connection_id: id, model };
  }

  // ---------- 顯示 ----------
  async function info(ai: string) {
    const agent = await queue.agentOf(ai);
    return agent ? view(agent) : null;
  }
  async function view(agent: typeof cloud_agents.$inferSelect) {
    const [connection, today, runs] = await Promise.all([
      store.find(agent.connection_id),
      usageOf(orm, agent.ai_id),
      orm
        .select()
        .from(cloud_runs)
        .where(eq(cloud_runs.ai_id, agent.ai_id))
        .orderBy(desc(cloud_runs.started_at))
        .limit(SHOWN_RUNS),
    ]);
    return {
      connectionId: agent.connection_id,
      connectionName: connection?.name || null,
      kindLabel: connection ? labelOf(connection.kind) : null,
      model: agent.model,
      official: !!connection && !isPrivate(connection),
      private: !!connection && isPrivate(connection),
      maxTools: agent.max_tools,
      maxTokens: agent.max_tokens,
      state: agent.state,
      stateNote: agent.state_note || null,
      today,
      runs: runs.map(
        ({ id, started_at, reason, tools, tokens, result, note }) => ({
          id,
          startedAt: new Date(started_at).toISOString(),
          reason,
          tools,
          tokens,
          result,
          note: note || null,
        }),
      ),
    };
  }
  /** 我的 AI 清單裡，雲端的加上 cloud。一次查完，不要每隻各問一次 */
  async function decorate(items: { participantId: string; cloud?: object }[]) {
    if (!items.length) return;
    const ids = items.map(({ participantId }) => participantId);
    const agents = await orm
      .select()
      .from(cloud_agents)
      .where(anyOf(cloud_agents.ai_id, ids));
    const views = new Map(
      await Promise.all(
        agents.map(async (agent) => [agent.ai_id, await view(agent)] as const),
      ),
    );
    for (const item of items) {
      const cloud = views.get(item.participantId);
      if (cloud) item.cloud = cloud;
    }
  }

  // ---------- 建立 ----------
  /** 新增表單：每個加入的專案能不能建、有哪些設定和模型可以選 */
  async function options(ctx: RequestScope, me: Person) {
    await moveOld(ctx);
    const asAdmin = await isAdmin(ctx, me);
    const usable = await orm
      .select()
      .from(model_connections)
      .where(
        and(
          eq(model_connections.status, "ok"),
          ne(model_connections.project, ""),
        ),
      )
      .orderBy(asc(model_connections.created_at));
    const projects = [];
    for (const project of projectsOf.joined(me)) {
      const canCreate = await canCreateIn(me, asAdmin, project);
      const own = usable.filter(
        (each) => canCreate && each.project === project,
      );
      const choices = own.flatMap((connection) =>
        modelsOf(connection).map((model) => ({
          connectionId: connection.id,
          connectionName: connection.name,
          model,
          official: !isPrivate(connection),
          private: isPrivate(connection),
        })),
      );
      projects.push({
        project,
        name: nameOf(project),
        canCreate,
        leaders: await leaderNames(ctx, project),
        choices,
      });
    }
    const canCreate = projects.some((each) => each.canCreate);
    return {
      canCreate,
      isAdmin: asAdmin,
      reason: canCreate ? null : "not_leader",
      projects,
      defaults: DEFAULTS,
    };
  }
  async function create(ctx: RequestScope, me: Person, body: Body) {
    requireHuman(me);
    await moveOld(ctx);
    const project = typeof body.project === "string" ? body.project : "";
    if (!projectsOf.joined(me).includes(project))
      throw invalid("請選這隻雲端 AI 屬於哪個專案（只能選一個你在的專案）");
    if (!(await canCreateIn(me, await isAdmin(ctx, me), project)))
      throw new ApiError(
        403,
        "NOT_LEADER",
        `只有「${nameOf(project)}」的專案負責人和管理員能新增雲端 AI`,
      );
    const choice = await readChoice(body, project);
    const { maxTools, maxTokens } = readLimits(body);
    // Token 只在伺服器裡用，不給任何人看，也不會過期。先加密：沒有主密鑰就不建
    const token = newToken();
    const token_enc = await secrets.encrypt(token);
    const ai = await createAi(ctx, me, {
      ...body,
      projects: [project],
    });
    await identity.saveToken(ai.participantId, token);
    await orm.insert(cloud_agents).values({
      ai_id: ai.participantId,
      ...choice,
      max_tools: maxTools,
      max_tokens: maxTokens,
      updated_at: Date.now(),
      token_enc,
    });
    invalidatePeople();
    const cloud = await info(ai.participantId);
    return { ...ai, token: undefined, cloud }; // Token 不給任何人看
  }
  /** 改所屬專案前先問：雲端 AI 用的是專案的金鑰，不能帶到別的專案 */
  async function checkProjects(ai: string, next: string[]) {
    const agent = await queue.agentOf(ai);
    if (!agent) return;
    const project = (await store.find(agent.connection_id))?.project;
    if (project && next.length === 1 && next[0] === project) return;
    throw new ApiError(
      400,
      "CLOUD_ONE_PROJECT",
      project
        ? `雲端 AI 只屬於「${nameOf(project)}」，用那個專案的金鑰，不能改所屬專案。要在別的專案用，請在那個專案另建一隻。`
        : "這隻雲端 AI 的模型設定已刪除，請先改選模型設定再改專案。",
    );
  }

  // ---------- 主人和管理員管自己的 ----------
  async function openToManage(c: Context<ApiEnv>) {
    const me = c.get("me");
    requireHuman(me);
    const people = await peopleMap(c.get("ctx"));
    const ai = people.get(c.req.param("id") as string);
    const isNearby =
      !!ai && projectsOf(ai).some((project) => isNear(me, project));
    const asAdmin = isNearby && adminOf.is(people, me);
    if (ai?.kind !== "ai" || (ai.owner_id !== me.id && !asAdmin))
      throw new ApiError(404, "NOT_FOUND", "找不到這位 AI");
    const agent = await queue.agentOf(ai.id);
    if (!agent) throw new ApiError(400, "NOT_CLOUD", "這位 AI 不是雲端 AI");
    return { me, ai, agent, asAdmin };
  }
  async function edit(
    { me, ai, agent, asAdmin }: Awaited<ReturnType<typeof openToManage>>,
    body: Body,
  ) {
    const { ai_id, connection_id, model } = agent;
    const { maxTools, maxTokens } = readLimits(body, {
      maxTools: agent.max_tools,
      maxTokens: agent.max_tokens,
    });
    let choice = { connection_id, model };
    if (body.connectionId !== undefined || body.model !== undefined) {
      const current = await store.find(connection_id);
      const project = current?.project || projectsOf(ai)[0];
      if (!asAdmin && !(await leads(me, project)))
        throw new ApiError(
          403,
          "NOT_LEADER",
          "只有專案負責人和管理員能換雲端 AI 的模型",
        );
      const wanted = {
        connectionId: body.connectionId ?? connection_id,
        model: body.model ?? model,
      };
      choice = await readChoice(wanted, project);
    }
    const isSwitched =
      choice.connection_id !== connection_id || choice.model !== model;
    await orm
      .update(cloud_agents)
      .set({
        ...choice,
        max_tools: maxTools,
        max_tokens: maxTokens,
        ...(isSwitched ? { state: "ready", state_note: "" } : {}),
        updated_at: Date.now(),
      })
      .where(eq(cloud_agents.ai_id, ai_id));
    if (isSwitched) invalidatePeople();
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/cloud-ai/options", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      return c.json(await options(c.get("ctx"), me));
    })
    .patch("/api/my-ais/:id/cloud", async (c) => {
      const found = await openToManage(c);
      await edit(found, await readJson(c.req.raw));
      return c.json({ cloud: await info(found.ai.id) });
    })
    // 不算在每天的輪數上限
    .post("/api/my-ais/:id/cloud/run", async (c) => {
      const { me, ai, agent } = await openToManage(c);
      if (agent.state === "error")
        throw new ApiError(
          409,
          "CLOUD_ERROR",
          `現在叫不醒：${agent.state_note}`,
        );
      const reason = `${me.name} 按了再跑一輪`;
      const result = await queue.start(ai.id, reason, { isManual: true });
      const started = result === "started";
      kick(c.env.base);
      return c.json({ started, cloud: await info(ai.id) });
    });
  return { routes, create, checkProjects, decorate };
}
