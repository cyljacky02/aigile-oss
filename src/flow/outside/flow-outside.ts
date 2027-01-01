// 流程的對外：通知、呼叫 API、在電腦上跑腳本、等外面觸發。這裡只把各部分接起來。
// 網址和金鑰只放專案設定，流程只挑名稱；預設關，專案負責人打開。人寫的字只當資料，不組成給 AI 照做的指令
import type { Hono } from "hono";
import type { ApiEnv, People, Person, RequestScope } from "../../api.ts";
import type { CreateMessage } from "../../cards/card-tools.ts";
import type { Orm } from "../../db/client.ts";
import { flowAddresses } from "./flow-addresses.ts";
import { flowCallbacks } from "./flow-callbacks.ts";
import { connectionAccess } from "./flow-connection-access.ts";
import { connectionDrafts } from "./flow-connection-draft.ts";
import { connectionInput } from "./flow-connection-input.ts";
import { connectionLibrary } from "./flow-connection-library.ts";
import { connectionStore } from "./flow-connection-store.ts";
import { connectionView } from "./flow-connection-view.ts";
import { flowConnections } from "./flow-connections.ts";
import { flowDeliveries } from "./flow-deliveries.ts";
import { deliveryHistory } from "./flow-delivery-history.ts";
import { deliveryStore } from "./flow-delivery-store.ts";
import { flowOutsideSchedule } from "./flow-outside-schedule.ts";
import { flowRequests } from "./flow-request.ts";
import { flowRunNotices } from "./flow-run-notices.ts";
import { flowRunQueue } from "./flow-run-queue.ts";
import { type Card, flowRunRecords } from "./flow-run-records.ts";
import type { NewStep } from "../flow-types.ts";
import { flowRunResults } from "./flow-run-results.ts";
import { flowRunSender } from "./flow-run-send.ts";
import { flowScripts } from "./flow-scripts.ts";
import type { LauncherDevices } from "../../launcher/launcher-devices.ts";

/** 不用登入的：回報看網址裡的簽章，啟動器看電腦的金鑰 */
export const OPEN_FLOW_ROUTES = [
  "POST /api/flow-callback/:runId/:sig",
  "POST /api/launcher/scripts",
  "POST /api/launcher/runs/:id/claim",
  "POST /api/launcher/runs/:id/result",
];
/** 背景工作沒有請求，傳空的 */
type Scope = Partial<RequestScope>;

export interface FlowOutsideDeps {
  orm: Orm;
  /** maxBytes：內容上限，沒給用平常的 */
  readJson(req: Request, maxBytes?: number): Promise<Record<string, unknown>>;
  getJson<Value>(key: string): Promise<Value | null>;
  setJson(key: string, value: unknown): Promise<void>;
  randId(prefix: string): string;
  nowIso(): string;
  newToken(): string;
  sha256(text: string): Promise<string>;
  encrypt(text: string): Promise<string>;
  decrypt(saved: string | null | undefined): Promise<string>;
  sign(text: string): Promise<string>;
  /** 連外面；伺服器會再看一次 DNS 查到的位址 */
  fetchOutside(url: string, init: RequestInit): Promise<Response>;
  /** 哪些網址可以用：cloud、lan、strict */
  net: string;
  /** 試用站放行的本機接收端，沒有是空字串 */
  testOrigin: string;
  background(work: () => Promise<unknown>): void;
  /** 讀好專案、唯讀名單和專案角色 */
  ready(): Promise<unknown>;
  peopleMap(ctx: Scope): Promise<People>;
  projectsOf(person: Person): string[];
  isKnownProject(project: string): boolean;
  isManager(ctx: Scope, me: Person, project: string): Promise<boolean>;
  isAdmin(ctx: Scope, me: Person): Promise<boolean>;
  isReadOnly(person: Person, project: string): boolean;
  roleNamesIn(person: Person, project: string): string[];
  cardKey(card: Card): string | null;
  createMessage: CreateMessage;
  requireLauncher: LauncherDevices["requireLauncher"];
  /** 重算這張卡的流程 */
  refreshFlow(
    card: Card,
    ctx: { system: true },
    me: Person | undefined,
  ): Promise<unknown>;
}

export function flowOutside(deps: FlowOutsideDeps) {
  const { readJson, background } = deps;
  const addresses = flowAddresses(deps);
  const store = connectionStore(deps);
  const access = connectionAccess(deps);
  const deliveries = deliveryStore(deps.orm);
  const scripts = flowScripts({ ...deps, store });
  const listScripts = scripts.listFor;

  const library = connectionLibrary({ ...deps, store, access, addresses });
  const reader = connectionInput({ ...deps, addresses });
  const drafts = connectionDrafts({ ...deps, addresses, library, reader });
  const requests = flowRequests({ ...deps, addresses });
  const view = connectionView({
    ...deps,
    store,
    access,
    addresses,
    library,
    listScripts,
  });
  const connections = flowConnections({
    ...deps,
    readJson,
    store,
    access,
    drafts,
    requests,
    deliveries,
    view,
  });
  const events = flowDeliveries({ ...deps, store, deliveries, requests });
  const { send: sendDelivery, noteResult, messageStatements } = events;
  const history = deliveryHistory({
    ...deps,
    store,
    access,
    deliveries,
    send: sendDelivery,
  });

  const records = flowRunRecords({ ...deps, store });
  const notices = flowRunNotices(deps);
  const results = flowRunResults({
    ...deps,
    records,
    notices,
    startSending: (id) => background(() => sendRun(id)),
  });
  const sender = flowRunSender({
    ...deps,
    records,
    notices,
    results,
    requests,
    deliveries,
    noteResult,
  });
  const sendRun = (id: string) => sender.send(id);
  const { dispatch } = flowRunQueue({
    ...deps,
    store,
    access,
    records,
    results,
    send: sendRun,
    listScripts,
  });
  const callbacks = flowCallbacks({
    ...deps,
    store,
    records,
    results,
    deliveries,
  });
  const { tick } = flowOutsideSchedule({
    ...deps,
    deliveries,
    sendDelivery,
    sendRun,
    results,
  });

  /** 自動步驟失敗後，人的決定：retry 再跑一次、release 放行、stop 整張停掉 */
  async function decide(
    card: Card,
    step: NewStep,
    me: Person,
    choice: "retry" | "release" | "stop",
    reason: string,
  ) {
    const by = me.id;
    if (choice === "retry")
      await records.addEvent(card, step.id, "autoRetry", {
        value: {},
        reason: reason || null,
        by,
      });
    else if (choice === "release") {
      const value = { note: "放行" };
      await records.addEvent(card, step.id, "autoRelease", {
        value,
        reason,
        by,
      });
      await records.giveItems(card, step, `放行：${reason}`, by);
    } else
      await records.addEvent(card, step.id, "stop", {
        condition: "sys",
        reason,
        by,
      });
    const what = { retry: "再跑一次", release: "放行", stop: "整張停掉" };
    const why = reason ? `：${reason}` : "";
    const line = `流程「${step.name}」自動步驟：${what[choice]}${why}`;
    await records.addLog(card, line, by, "網頁");
  }
  /** 存流程時查：這個專案現在有哪些連線、腳本 */
  async function refs(ctx: RequestScope, project: string) {
    const { conns } = await store.read(project);
    const available = await listScripts(ctx, project);
    return {
      conns: new Set(conns.map(({ id }) => id)),
      scripts: new Set(available.map(({ id }) => id)),
    };
  }
  const routes: Hono<ApiEnv>[] = [
    library.routes,
    connections.routes,
    history.routes,
    callbacks.routes,
    scripts.scriptRoutes({ records, results }),
  ];
  return {
    routes,
    dispatch,
    decide,
    refs,
    tick,
    runsFor: scripts.runsFor,
    messageStatements,
  };
}
