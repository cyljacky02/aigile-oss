// 舊版的模型設定是全站共用（project 是空的）：有雲端 AI 在用的，搬到那隻 AI 的專案；
// 沒有人用的留著，在系統設定的總覽請管理員到專案重貼金鑰，再刪掉
import { and, asc, eq, exists, getColumns, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  type ApiEnv,
  type Db,
  type Person,
  type RequestScope,
} from "./api.ts";
import { anyOf, asStatement } from "./db/client.ts";
import { cloud_agents, model_connections as saved } from "./db/schema.ts";
import type { ConnectionDeps } from "./model-connections.ts";
import type {
  Connection,
  ConnectionStore,
  ConnectionStoreDeps,
} from "./model-connection-store.ts";
import { labelOf } from "./model-providers.ts";

/** app_settings：搬了哪些；seen：管理員看過了 */
const MOVED = "model_conn_moved";
interface Moved {
  at: string;
  items: { name: string; project: string }[];
  seen: boolean;
}

export interface MoveDeps
  extends
    Pick<ConnectionStoreDeps, "getJson" | "setJson">,
    Pick<
      ConnectionDeps,
      | "orm"
      | "randId"
      | "nowIso"
      | "peopleMap"
      | "projectsOf"
      | "PROJECTS"
      | "isNear"
      | "invalidatePeople"
    > {
  db: Pick<Db, "batch">;
  nameOf(project: string): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
}

export function connectionMoves({
  orm,
  db,
  randId,
  nowIso,
  getJson,
  setJson,
  requireAdmin,
  peopleMap,
  projectsOf,
  PROJECTS,
  isNear,
  nameOf,
  invalidatePeople,
  store,
}: MoveDeps & { store: ConnectionStore }) {
  const readMoved = async () => (await getJson(MOVED)) as Moved | null;

  /**
   * 第一個專案拿原本那組，其他專案各複製一組（同一把金鑰）。回傳是不是這次搬的。
   * 第一句先搶，並留下只有這次知道的記號；後面每句都要看到記號才寫，所以同時搬只有一個成功
   */
  async function move(connection: Connection, users: Map<string, string[]>) {
    const { id } = connection;
    const [[first], ...others] = users;
    const at = nowIso();
    const mark = `moving:${randId("m", 12)}`;
    const isMine = and(eq(saved.id, id), eq(saved.updated_at, mark));
    const isUnmoved = and(eq(saved.id, id), eq(saved.project, ""));
    const copies = others.flatMap(([project, ais]) => {
      const copyId = randId("mc", 12);
      const copy = orm
        .select({
          ...getColumns(saved),
          id: sql<string>`${copyId}::text`.as("id"),
          project: sql<string>`${project}::text`.as("project"),
          created_at: sql<string>`${at}::text`.as("created_at"),
          updated_at: sql<string>`${at}::text`.as("updated_at"),
        })
        .from(saved)
        .where(isMine);
      const isClaimed = exists(
        orm.select({ id: saved.id }).from(saved).where(isMine),
      );
      return [
        orm.insert(saved).select(copy),
        orm
          .update(cloud_agents)
          .set({ connection_id: copyId })
          .where(
            and(
              eq(cloud_agents.connection_id, id),
              anyOf(cloud_agents.ai_id, ais),
              isClaimed,
            ),
          ),
      ];
    });
    const [claimed] = await db.batch(
      [
        orm
          .update(saved)
          .set({ project: first, updated_at: mark })
          .where(isUnmoved),
        ...copies,
        orm.update(saved).set({ updated_at: at }).where(isMine),
      ].map((query) => asStatement(query)),
    );
    return claimed === 1;
  }
  /** 專案 → 用這組設定的 AI。舊的 AI 可能在好幾個專案，算第一個 */
  async function usersOf(connection: Connection, ctx: RequestScope) {
    const people = await peopleMap(ctx);
    const rows = await orm
      .select({ id: cloud_agents.ai_id })
      .from(cloud_agents)
      .where(eq(cloud_agents.connection_id, connection.id));
    const users = new Map<string, string[]>();
    for (const { id } of rows) {
      const ai = people.get(id);
      const project = ai && projectsOf(ai)[0];
      if (project) users.set(project, [...(users.get(project) ?? []), id]);
    }
    return users;
  }

  let isDone = false;
  /** 看模型設定、建雲端 AI 之前先搬。失敗的那組整個回復，下次再搬，畫面照常 */
  async function moveOld(ctx: RequestScope) {
    if (isDone) return;
    const old = await orm
      .select()
      .from(saved)
      .where(eq(saved.project, ""))
      .orderBy(asc(saved.created_at));
    if (old.length) {
      const items: Moved["items"] = [];
      try {
        for (const connection of old) {
          const users = await usersOf(connection, ctx);
          if (!users.size || !(await move(connection, users))) continue;
          const { name, key_last4: last4 } = connection;
          const key = last4 ? `（••••${last4}）` : "";
          for (const project of users.keys()) {
            await store.record(
              project,
              { id: null, name: "系統" },
              `從全站設定搬過來：${name}${key}`,
              { name, last4 },
            );
            items.push({ name, project });
          }
        }
      } catch (error) {
        console.error(
          "model connection move failed:",
          (error as Error).message,
        );
        return;
      } finally {
        if (items.length) {
          const before = (await readMoved())?.items ?? [];
          await setJson(MOVED, {
            at: nowIso(),
            items: [...before, ...items],
            seen: false,
          });
        }
        invalidatePeople();
      }
    }
    isDone = true;
  }

  // ---------- 系統設定：各專案的模型設定總覽。只能看，不能新增、貼金鑰 ----------
  async function overview(me: Person) {
    const connections = await orm
      .select()
      .from(saved)
      .orderBy(asc(saved.created_at));
    const agents = await orm
      .select({ project: saved.project })
      .from(cloud_agents)
      .innerJoin(saved, eq(saved.id, cloud_agents.connection_id))
      .where(ne(saved.project, ""));
    const { today } = await store.usage();
    const moved = await readMoved();
    return {
      projects: PROJECTS.filter((project) => isNear(me, project)).map(
        (project) => {
          const own = connections.filter((each) => each.project === project);
          const tokens = own.map(({ id }) => today.get(id)?.tokens ?? 0);
          return {
            project,
            name: nameOf(project),
            connections: own.length,
            cloudAis: agents.filter((each) => each.project === project).length,
            tokensToday: tokens.reduce((sum, count) => sum + count, 0),
          };
        },
      ),
      unassigned: connections
        .filter(({ project }) => !project)
        .map(({ id, name, kind, key_last4, status }) => ({
          id,
          name,
          kindLabel: labelOf(kind),
          keyLast4: key_last4 || null,
          status,
        })),
      moved:
        moved && !moved.seen
          ? moved.items
              .filter(({ project }) => isNear(me, project))
              .map(({ name, project }) => ({
                name,
                project,
                projectName: nameOf(project),
              }))
          : [],
    };
  }

  const path = "/api/admin/model-connections";
  const routes = new Hono<ApiEnv>()
    .get(path, async (c) => {
      const ctx = c.get("ctx");
      await requireAdmin(ctx, c.get("me"), "看各專案的模型設定");
      await moveOld(ctx);
      return c.json(await overview(c.get("me")));
    })
    .post(`${path}/moved-seen`, async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "看各專案的模型設定");
      const moved = await readMoved();
      if (moved && !moved.seen) await setJson(MOVED, { ...moved, seen: true });
      return c.json({ ok: true });
    })
    // 只刪沒搬的舊設定
    .delete(`${path}/:id`, async (c) => {
      await requireAdmin(c.get("ctx"), c.get("me"), "刪除舊的全站模型設定");
      const connection = await store.find(c.req.param("id"));
      if (!connection || connection.project)
        throw new ApiError(
          404,
          "NOT_FOUND",
          "找不到這組舊的全站設定（專案的設定請到專案 ⚙ › 模型設定刪）",
        );
      return c.json({ ok: true, affected: await store.remove(connection) });
    });
  return { routes, moveOld };
}
