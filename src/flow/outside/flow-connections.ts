// 專案的對外連線：看、開關、新增、修改、刪除、測試
import { Hono } from "hono";
import {
  type ApiEnv,
  invalid,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../../api.ts";
import type { ConnectionAccess } from "./flow-connection-access.ts";
import type { ConnectionDrafts } from "./flow-connection-draft.ts";
import type { ConnectionView } from "./flow-connection-view.ts";
import {
  authenticationOf,
  type Connection,
  findConnection,
  type FlowConnectionStore,
  type FlowSettings,
  isPaused,
  isSameTarget,
  type Target,
} from "./flow-connection-store.ts";
import type { DeliveryStore } from "./flow-delivery-store.ts";
import type { FlowOutsideDeps } from "./flow-outside.ts";
import type { FlowRequests } from "./flow-request.ts";

const MAX_CONNECTIONS = 20;
/** 測試時送的假資料 */
const SAMPLE = {
  type: "test",
  card: "DEMO-1",
  step: "開發",
  event: "done",
  status: "進行中",
  title: "（範例）登入頁加上忘記密碼",
  owner: "小美",
  doer: "小明",
};

interface Deps extends Pick<
  FlowOutsideDeps,
  "peopleMap" | "projectsOf" | "isReadOnly" | "randId" | "nowIso"
> {
  readJson: ReadJson;
  store: FlowConnectionStore;
  access: ConnectionAccess;
  drafts: ConnectionDrafts;
  requests: FlowRequests;
  deliveries: DeliveryStore;
  view: ConnectionView;
}

export function flowConnections({
  peopleMap,
  projectsOf,
  isReadOnly,
  randId,
  nowIso,
  readJson,
  store,
  access,
  drafts,
  requests,
  deliveries,
  view,
}: Deps) {
  async function readFailTarget(
    ctx: RequestScope,
    project: string,
    settings: FlowSettings,
    value: unknown,
  ): Promise<Target | null> {
    if (value === null) return null;
    const { kind, id } = (value ?? {}) as Partial<Target>;
    if (kind !== "person" && kind !== "group" && kind !== "conn")
      throw invalid("failTo 只能是 person、group、conn 或 null");
    if (kind === "group") return { kind };
    if (kind === "conn") findConnection(settings, id);
    else {
      const person = (await peopleMap(ctx)).get(id as string);
      const canReceive =
        person?.status === "active" &&
        projectsOf(person).includes(project) &&
        !isReadOnly(person, project);
      if (!canReceive) throw invalid("這個人不在專案裡");
    }
    return { kind, id };
  }
  async function configure(
    ctx: RequestScope,
    me: Person,
    project: string,
    input: Record<string, unknown>,
    base: string,
  ) {
    const settings = await store.read(project);
    for (const [field, what] of [
      ["on", "流程的對外連線與腳本"],
      ["sendTitle", "對外送標題"],
    ] as const) {
      const value = input[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean")
        throw invalid(field + " 需為 true／false");
      if (settings[field] !== value) {
        const line = `${me.name} ${value ? "打開" : "關掉"}${what}`;
        await store.record(project, me, line);
      }
      settings[field] = value;
    }
    if (input.failTo !== undefined) {
      const { failTo: before } = settings;
      const next = await readFailTarget(ctx, project, settings, input.failTo);
      if (!isSameTarget(before, next) && (before || next))
        await store.record(project, me, `${me.name} 改了流程失敗時通知誰`);
      settings.failTo = next;
    }
    await store.save(project, settings, base);
  }
  async function add(
    me: Person,
    project: string,
    input: Record<string, unknown>,
    base: string,
  ) {
    const settings = await store.read(project);
    if (settings.conns.length >= MAX_CONNECTIONS)
      throw invalid(`一個專案最多 ${MAX_CONNECTIONS} 條連線`);
    const draft = { project, me, settings, input, previous: null, base };
    const { connection } = await drafts.prepare(draft);
    Object.assign(connection, { by: me.id, at: nowIso() });
    settings.conns = [...settings.conns, connection];
    if (input.turnOn === true && !settings.on) {
      settings.on = true;
      const line = `${me.name} 打開流程的對外連線與腳本`;
      await store.record(project, me, line);
    }
    await store.save(project, settings, base);
    const { id, name, host } = connection;
    await store.record(
      project,
      me,
      `${me.name} 新增連線「${name}」（${host}）`,
    );
    return id;
  }
  function setPaused(
    connection: Connection,
    previous: Connection,
    enabled: boolean,
    me: Person,
  ) {
    if (!enabled) {
      if (!isPaused(previous))
        Object.assign(connection, {
          enabled: false,
          offBy: me.id,
          offAt: nowIso(),
        });
      return;
    }
    // 重新打開之後，連續失敗從頭算
    if (isPaused(previous)) connection.resumedAt = Date.now();
    delete connection.enabled;
    delete connection.offBy;
    delete connection.offAt;
    delete connection.offAuto;
  }
  async function edit(
    me: Person,
    project: string,
    settings: FlowSettings,
    previous: Connection,
    input: Record<string, unknown>,
    base: string,
  ) {
    const draft = { project, me, settings, input, previous, base };
    const { connection } = await drafts.prepare(draft);
    const { enabled } = input;
    if (enabled !== undefined) {
      if (typeof enabled !== "boolean")
        throw invalid("enabled 需為 true／false");
      setPaused(connection, previous, enabled, me);
    }
    settings.conns = settings.conns.map((each) =>
      each === previous ? connection : each,
    );
    await store.save(project, settings, base);
    const wasPaused = isPaused(previous);
    let action = "修改";
    if (enabled === false && !wasPaused) action = "暫停";
    if (enabled === true && wasPaused) action = "打開";
    const isNewSecret =
      authenticationOf(connection).secretEnc !==
      authenticationOf(previous).secretEnc;
    const line = `${me.name} ${action}連線「${connection.name}」${isNewSecret ? "、換金鑰" : ""}`;
    await store.record(project, me, line);
  }
  async function remove(me: Person, project: string, id: string, base: string) {
    const settings = await store.read(project);
    const connection = findConnection(settings, id);
    settings.conns = settings.conns.filter((each) => each !== connection);
    if (isSameTarget(settings.failTo, { kind: "conn", id: connection.id }))
      settings.failTo = null;
    await store.forgetResult(project, connection.id);
    await store.save(project, settings, base);
    const line = `${me.name} 刪除連線「${connection.name}」`;
    await store.record(project, me, line);
  }

  // ---------- 測試 ----------
  async function test(connection: Connection, id: string, base: string) {
    const link = `${base}/#card/DEMO-1`;
    const values = { ...SAMPLE, id, link, at: nowIso() };
    return requests.send(connection, base, values);
  }
  /** 給前端看的，不含內部比對用的 */
  function shownResult(outcome: Awaited<ReturnType<typeof test>>) {
    const shown = { ...outcome };
    delete shown.targetHash;
    delete shown.replayable;
    return shown;
  }

  const path = "/api/projects/:id/flow-ext";
  const routes = new Hono<ApiEnv>()
    .get(path, async (c) => {
      const project = access.projectOf(c);
      access.assertIn(c.get("me"), project);
      return c.json(await view(c.get("ctx"), c.get("me"), project));
    })
    .put(path, async (c) => {
      const project = await access.openToManage(c);
      const me = c.get("me");
      const ctx = c.get("ctx");
      const input = await readJson(c.req.raw);
      await configure(ctx, me, project, input, c.env.base);
      return c.json(await view(ctx, me, project));
    })
    .post(`${path}/connections`, async (c) => {
      const project = await access.openToManage(c);
      const me = c.get("me");
      const input = await readJson(c.req.raw);
      const created = await add(me, project, input, c.env.base);
      return c.json({ ...(await view(c.get("ctx"), me, project)), created });
    })
    .put(`${path}/connections/:connId`, async (c) => {
      const project = await access.openToManage(c);
      const me = c.get("me");
      const input = await readJson(c.req.raw);
      const settings = await store.read(project);
      const previous = findConnection(settings, c.req.param("connId"));
      await edit(me, project, settings, previous, input, c.env.base);
      return c.json(await view(c.get("ctx"), me, project));
    })
    .delete(`${path}/connections/:connId`, async (c) => {
      const project = await access.openToManage(c);
      const me = c.get("me");
      await remove(me, project, c.req.param("connId"), c.env.base);
      return c.json(await view(c.get("ctx"), me, project));
    })
    .post(`${path}/connections/:connId/test`, async (c) => {
      const project = await access.openToManage(c);
      const settings = await store.read(project);
      const connection = findConnection(settings, c.req.param("connId"));
      const created_at = Date.now();
      const id = randId("dlv");
      const outcome = await test(connection, id, c.env.base);
      const delivery = {
        id,
        project,
        conn_id: connection.id,
        conn_name: connection.name,
        kind: "test",
        event: "test",
        state: outcome.ok ? "ok" : "failed",
        tries: 1,
        created_at,
      };
      await deliveries.record(delivery, outcome);
      return c.json(shownResult(outcome));
    })
    // 還沒存的先送一則；修改時沒重填的金鑰用存著的
    .post(`${path}/test`, async (c) => {
      const project = await access.openToManage(c);
      const input = await readJson(c.req.raw);
      const settings = await store.read(project);
      const { base } = c.env;
      const previous = input.connId
        ? findConnection(settings, input.connId)
        : null;
      const { connection, proof } = await drafts.prepare({
        project,
        me: c.get("me"),
        settings,
        input,
        previous,
        base,
        isTest: true,
      });
      const outcome = await test(connection, "run_test", base);
      const result = shownResult(outcome);
      return c.json(
        outcome.ok && proof ? { ...result, templateTest: proof } : result,
      );
    });
  return { routes };
}
