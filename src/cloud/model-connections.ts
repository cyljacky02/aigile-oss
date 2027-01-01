// 專案的模型設定：網址、金鑰、可以用的模型。負責人和管理員管，一般成員只能看；費用算在專案
import { and, eq, ne } from "drizzle-orm";
import { Hono, type Context } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import { model_connections as saved } from "../db/schema.ts";
import type { MasterKey } from "./master-key.ts";
import { checkModelUrl } from "./model-addresses.ts";
import {
  lastFour,
  readKey,
  readModels,
  readName,
  readUrl,
} from "./model-connection-input.ts";
import type { Connection, ConnectionStore } from "./model-connection-store.ts";
import { isKind, isOfficial, KINDS, listKinds } from "./model-providers.ts";
import type { ProjectModels } from "./project-models.ts";

const SHOWN_LOG = 50;

export interface ConnectionDeps {
  orm: Orm;
  readJson: ReadJson;
  randId(prefix: string, length: number): string;
  nowIso(): string;
  requireHuman(me: Person): void;
  peopleMap(ctx: Partial<RequestScope>): Promise<People>;
  adminOf: {
    /** 代表的管理員，通知他 */
    (people: People): Person | null;
    is(people: People, me: Person): boolean;
  };
  projectsOf: {
    (person: Person): string[];
    /** 自己加入的 */
    joined(person: Person): string[];
  };
  leadersOf(project: string): Promise<string[]>;
  /** 專案跟他在同一個工作區 */
  isNear(me: Person, project: string): boolean;
  /** 沒封存的專案 id，內容會原地更新 */
  PROJECTS: string[];
  invalidatePeople(): void;
}
interface Deps extends ConnectionDeps {
  store: ConnectionStore;
  secrets: MasterKey;
  calls: ProjectModels;
  /** 舊的全站設定搬到專案 */
  moveOld(ctx: RequestScope): Promise<void>;
  /** 測試成功後，用這組設定、叫不醒的 AI 恢復 */
  recover(connection: string): Promise<void>;
  kick(base: string): void;
}

export function modelConnections({
  orm,
  readJson,
  randId,
  nowIso,
  requireHuman,
  peopleMap,
  adminOf,
  projectsOf,
  leadersOf,
  PROJECTS,
  invalidatePeople,
  store,
  secrets,
  calls,
  moveOld,
  recover,
  kick,
}: Deps) {
  // ---------- 誰能看、誰能改 ----------
  /** 網址上的專案。多解碼一次：一直都是這樣，專案編號裡有 % 時才有差 */
  const projectOf = (c: Context) =>
    decodeURIComponent(c.req.param("id") as string);
  /** 回傳能不能改；不在專案的人看不到 */
  async function canManage(ctx: RequestScope, me: Person, project: string) {
    requireHuman(me);
    if (!PROJECTS.includes(project))
      throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
    const isManager =
      adminOf.is(await peopleMap(ctx), me) ||
      (await leadersOf(project)).includes(me.id);
    if (!isManager && !projectsOf(me).includes(project))
      throw new ApiError(403, "NOT_MEMBER", "你不在這個專案");
    return isManager;
  }
  /** 要改的都先過這裡。回傳專案 */
  async function openToManage(c: Context<ApiEnv>) {
    const project = projectOf(c);
    if (!(await canManage(c.get("ctx"), c.get("me"), project)))
      throw new ApiError(
        403,
        "NOT_LEADER",
        "只有專案負責人和管理員能改模型設定",
      );
    return project;
  }
  async function findIn(project: string, id: string) {
    const connection = await store.find(id);
    if (connection?.project !== project)
      throw new ApiError(404, "NOT_FOUND", "找不到這組模型設定");
    return connection;
  }
  async function leaderNames(ctx: RequestScope, project: string) {
    const people = await peopleMap(ctx);
    const leaders = await leadersOf(project);
    return leaders.map((id) => people.get(id)?.name).filter(Boolean);
  }
  async function assertNameFree(project: string, name: string, except = "") {
    const [taken] = await orm
      .select({ id: saved.id })
      .from(saved)
      .where(
        and(
          eq(saved.project, project),
          eq(saved.name, name),
          ne(saved.id, except),
        ),
      );
    if (taken)
      throw new ApiError(409, "DUPLICATE_NAME", "這個專案已經有同名的模型設定");
  }

  // ---------- 新增、修改 ----------
  async function create(
    me: Person,
    project: string,
    body: Record<string, unknown>,
  ) {
    const { kind } = body;
    if (!isKind(kind)) throw invalid(`種類只能是 ${KINDS.join("、")}`);
    const name = readName(body.name);
    const url = readUrl(kind, body.url);
    const models = readModels(body.models) ?? [];
    const key = readKey(body.key);
    await assertNameFree(project, name);
    const key_enc = key ? await secrets.encrypt(key) : "";
    const id = randId("mc", 12);
    const at = nowIso();
    await orm.insert(saved).values({
      id,
      project,
      name,
      kind,
      url,
      key_enc,
      key_last4: lastFour(key),
      models: JSON.stringify(models),
      created_by: me.id,
      created_at: at,
      updated_at: at,
    });
    const withKey = key ? `，金鑰 ••••${lastFour(key)}` : "";
    await store.record(project, me, `${name}：新增${withKey}`);
    return (await store.find(id)) as Connection;
  }
  async function edit(
    me: Person,
    before: Connection,
    body: Record<string, unknown>,
  ) {
    const { id, project } = before;
    const name = body.name === undefined ? before.name : readName(body.name);
    if (name !== before.name) await assertNameFree(project, name, id);
    const url =
      body.url === undefined ? before.url : readUrl(before.kind, body.url);
    const models = readModels(body.models);
    const key = readKey(body.key);
    const isRemoving = body.removeKey === true;
    if (url !== before.url && before.key_enc && !key && !isRemoving)
      throw new ApiError(
        400,
        "KEY_REQUIRED",
        "換了網址要重貼金鑰（或刪除金鑰）：存好的金鑰只會送到原本的網址。",
      );
    const changes: string[] = [];
    let { key_enc, key_last4 } = before;
    const old = key_last4;
    if (isRemoving) {
      key_enc = key_last4 = "";
      changes.push(`刪除金鑰 ••••${old}`);
    } else if (key) {
      key_enc = await secrets.encrypt(key);
      key_last4 = lastFour(key);
      changes.push(
        old
          ? `更換金鑰 ••••${old} → ••••${key_last4}`
          : `設定金鑰 ••••${key_last4}`,
      );
    }
    const chosen = models ? JSON.stringify(models) : before.models;
    if (name !== before.name) changes.push(`改名（原本「${before.name}」）`);
    if (url !== before.url) changes.push(`改網址 ${url}`);
    if (models && chosen !== before.models)
      changes.push(`改模型（${models.length} 個）`);
    const mustTest = url !== before.url || key_enc !== before.key_enc;
    await orm
      .update(saved)
      .set({
        name,
        url,
        key_enc,
        key_last4,
        models: chosen,
        status: mustTest ? "untested" : before.status,
        updated_at: nowIso(),
      })
      .where(eq(saved.id, id));
    if (changes.length)
      await store.record(project, me, `${name}：${changes.join("、")}`);
    if (name !== before.name) invalidatePeople();
  }

  // ---------- 連到模型 ----------
  /** 還沒存的，用表單上的網址和金鑰；存好的金鑰只送到原本的網址 */
  async function discover(project: string, body: Record<string, unknown>) {
    const found = body.id ? await findIn(project, String(body.id)) : null;
    const kind = found?.kind || (isKind(body.kind) ? body.kind : "custom");
    const url = readUrl(kind, body.url ?? found?.url);
    const given = readKey(body.key);
    return calls.list(
      { kind, url },
      async () => given || (found?.url === url ? calls.keyOf(found) : ""),
    );
  }
  async function test(connection: Connection, model: string) {
    const result = await calls.tryOut(connection, model);
    const { ok, status, message } = result;
    await orm
      .update(saved)
      .set({
        status,
        last_test: message,
        last_test_at: Date.now(),
        // 修好了，下次再壞要再通知
        ...(ok ? { notified_at: 0 } : {}),
      })
      .where(eq(saved.id, connection.id));
    if (ok) await recover(connection.id);
    return result;
  }

  /** 改完、測完的樣子 */
  const latest = async (id: string) =>
    store.view((await store.find(id)) as Connection, await store.usage());
  const path = "/api/projects/:id/model-connections";
  const routes = new Hono<ApiEnv>()
    // 一般成員看得到用量，看不到末四碼和變更紀錄
    .get(path, async (c) => {
      const ctx = c.get("ctx");
      const project = projectOf(c);
      const canEdit = await canManage(ctx, c.get("me"), project);
      await moveOld(ctx);
      const usage = await store.usage();
      const rows = await store.listIn(project);
      const log = canEdit
        ? { log: (await store.readLog(project)).slice(0, SHOWN_LOG) }
        : {};
      return c.json({
        project,
        canEdit,
        leaders: await leaderNames(ctx, project),
        masterKey: secrets.source ? "ok" : "missing",
        masterSource: secrets.source,
        kinds: listKinds(),
        connections: rows.map((row) => store.view(row, usage, canEdit)),
        ...log,
      });
    })
    .post(`${path}/check-url`, async (c) => {
      await openToManage(c);
      const { kind: given, url } = await readJson(c.req.raw);
      const checked = checkModelUrl(url);
      const official = isOfficial(isKind(given) ? given : "custom", url);
      return c.json({
        ...checked,
        official: checked.ok && official,
        private: checked.ok && !official,
      });
    })
    .post(path, async (c) => {
      const project = await openToManage(c);
      const body = await readJson(c.req.raw);
      const connection = await create(c.get("me"), project, body);
      return c.json({ connection: store.view(connection) }, 201);
    })
    .patch(`${path}/:cid`, async (c) => {
      const project = await openToManage(c);
      const connection = await findIn(project, c.req.param("cid"));
      await edit(c.get("me"), connection, await readJson(c.req.raw));
      return c.json({ connection: await latest(connection.id) });
    })
    .delete(`${path}/:cid`, async (c) => {
      const project = await openToManage(c);
      const connection = await findIn(project, c.req.param("cid"));
      const affected = await store.remove(connection);
      const asleep = affected ? `（${affected} 隻 AI 叫不醒）` : "";
      const text = `${connection.name}：刪除整組設定${asleep}`;
      await store.record(project, c.get("me"), text);
      return c.json({ ok: true, affected });
    })
    .post(`${path}/discover`, async (c) => {
      const project = await openToManage(c);
      return c.json(await discover(project, await readJson(c.req.raw)));
    })
    .post(`${path}/:cid/test`, async (c) => {
      const project = await openToManage(c);
      const connection = await findIn(project, c.req.param("cid"));
      const { model } = await readJson(c.req.raw).catch(
        (): Record<string, unknown> => ({}),
      );
      const chosen = typeof model === "string" ? model.trim() : "";
      const result = await test(connection, chosen);
      if (result.ok) kick(c.env.base);
      return c.json({ ...result, connection: await latest(connection.id) });
    });
  return { routes, leaderNames };
}
