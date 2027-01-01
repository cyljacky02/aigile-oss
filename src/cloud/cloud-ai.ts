// 雲端 AI 和模型設定：把各部分接起來。
// master-key 加密金鑰；model-* 是專案的模型設定；cloud-agents 建立和修改；cloud-queue、cloud-runs、cloud-turns 排隊和執行
import { Hono } from "hono";
import type { ApiEnv } from "../api.ts";
import { cloudAgents, type AgentDeps } from "./cloud-agents.ts";
import { cloudIdentity, type IdentityDeps } from "./cloud-identity.ts";
import { cloudNotices } from "./cloud-notices.ts";
import { cloudQueue } from "./cloud-queue.ts";
import { cloudRuns, type RunDeps } from "./cloud-runs.ts";
import { cloudTurns, type CloudTurns } from "./cloud-turns.ts";
import type { MasterKey } from "./master-key.ts";
import { createModelClient, type ModelFetch } from "./model-client.ts";
import { modelConnections } from "./model-connections.ts";
import { connectionMoves, type MoveDeps } from "./model-connection-moves.ts";
import {
  connectionStore,
  type ConnectionStoreDeps,
} from "./model-connection-store.ts";
import { projectModels } from "./project-models.ts";

interface Deps
  extends
    AgentDeps,
    ConnectionStoreDeps,
    IdentityDeps,
    Omit<MoveDeps, "projectsOf">,
    Omit<RunDeps, "projectsOf"> {
  secrets: MasterKey;
  /** 測試換成假的；伺服器給會檢查連線位址的（node/cloud-fetch.ts） */
  fetchModel?: ModelFetch;
}

export function cloudAi(given: Deps) {
  const shared = {
    ...given,
    client: createModelClient(given.fetchModel),
    store: connectionStore(given),
    queue: cloudQueue(given),
    identity: cloudIdentity(given),
  };
  const notices = cloudNotices(shared);
  const runs = cloudRuns({ ...shared, notices, turns: () => turns });
  const { kick } = runs;
  const turns: CloudTurns = cloudTurns({ ...shared, notices, kick });
  const { moveOld, routes: overview } = connectionMoves(shared);
  const calls = projectModels(shared);
  const connections = modelConnections({
    ...shared,
    calls,
    moveOld,
    recover: shared.queue.recover,
    kick,
  });
  const { leaderNames } = connections;
  const agents = cloudAgents({ ...shared, moveOld, leaderNames, kick });

  const routes = new Hono<ApiEnv>();
  for (const part of [overview, connections.routes, agents.routes, runs.routes])
    routes.route("/", part);
  return {
    routes,
    create: agents.create,
    checkProjects: agents.checkProjects,
    decorate: agents.decorate,
    wake: runs.wake,
    drain: runs.drain,
    catchUp: runs.catchUp,
    usableModels: calls.usableModels,
    complete: calls.complete,
  };
}
export type CloudAi = ReturnType<typeof cloudAi>;
