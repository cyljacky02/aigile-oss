// 工作區：有哪些、這次操作在哪一個、建立、加人
import { and, asc, eq, ne, notExists, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type Person,
  type ReadJson,
  type RequestScope,
  type Statement,
} from "../api.ts";
import type { AdminWrites } from "../access/admin-writes.ts";
import { asStatement, type Orm } from "../db/client.ts";
import { participants, workspace_members, workspaces } from "../db/schema.ts";
import type { Actor } from "../gate.ts";

const HOME = "default";
const HOME_NAME = "預設工作區";
const MAX_NAME = 60;
/** 移除的成員留著這一列，重新加入時沿用 */
const REMOVED = "removed";

type Selected = Pick<Actor, "selectedWorkspaceId" | "selectedWorkspaceRole">;
interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  readJson: ReadJson;
  randId(prefix: string): string;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  requireReauth(me: Person): Promise<unknown>;
  isPlatformAdmin(person: Person): boolean;
  workspaceOf(person: Person): string;
  /** 這個部署有開預設以外的工作區 */
  hasOthers: boolean;
  canCreate(me: Person): Promise<boolean>;
  writes: Pick<AdminWrites, "record" | "event">;
}

export const missing = () =>
  new ApiError(404, "NOT_FOUND", "找不到工作區或申請");
const isInHome = (person: Person) =>
  (person.workspace_id || HOME) === HOME && !person.workspace_removed_at;
/** AI 看主人的資格 */
const memberOf = (person: Person) =>
  (person.kind === "ai" ? person.owner_id : person.id) ?? "";

export function workspaceList({
  orm,
  db,
  readJson,
  randId,
  requireHuman,
  requireAdmin,
  requireReauth,
  isPlatformAdmin,
  workspaceOf,
  hasOthers,
  canCreate,
  writes,
}: Deps) {
  const isKept = ne(workspace_members.role, REMOVED);
  const isMemberRow = (workspace: string, person: string) =>
    and(
      eq(workspace_members.workspace_id, workspace),
      eq(workspace_members.participant_id, person),
      isKept,
    );
  /** 不是預設的那些工作區，這個人在那裡的角色和名字 */
  async function membershipIn(workspace: string, person: Person) {
    const [row] = await orm
      .select({
        role: workspace_members.role,
        name: workspace_members.display_name,
      })
      .from(workspaces)
      .innerJoin(
        workspace_members,
        eq(workspace_members.workspace_id, workspaces.id),
      )
      .where(
        and(
          eq(workspaces.id, workspace),
          isMemberRow(workspace, memberOf(person)),
        ),
      );
    return row as typeof row | undefined;
  }
  async function isMember(workspace: string, person: Person) {
    if (workspace === HOME) return isInHome(person);
    const count = await orm.$count(
      workspace_members,
      isMemberRow(workspace, memberOf(person)),
    );
    return count > 0;
  }
  /** 平台管理員能進每個工作區，權限等同該區管理員；不會因此成為成員 */
  async function nameAsPlatformAdmin(person: Person, workspace: string) {
    if (workspace === HOME) return person.name;
    const [row] = await orm
      .select({ name: workspace_members.display_name })
      .from(workspaces)
      .leftJoin(
        workspace_members,
        and(
          eq(workspace_members.workspace_id, workspaces.id),
          eq(workspace_members.participant_id, person.id),
          isKept,
        ),
      )
      .where(eq(workspaces.id, workspace));
    if (!row) throw missing();
    return row.name || person.name;
  }
  /** 這次操作在哪個工作區。沒指定就是自己的；進不去的當作不存在 */
  async function select<Someone extends Person>(
    person: Someone,
    wanted: string | null,
    listOnly = false,
  ): Promise<Someone & Selected> {
    const own = workspaceOf(person);
    const workspace = wanted || own;
    if (person.kind === "ai" && workspace !== own) throw missing();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(workspace)) throw missing();
    const entered = { ...person, selectedWorkspaceId: workspace };
    if (isPlatformAdmin(person)) {
      const name = await nameAsPlatformAdmin(person, workspace);
      return { ...entered, name, selectedWorkspaceRole: "admin" };
    }
    if (workspace === HOME) {
      if (!isInHome(person) && !listOnly) throw missing();
      return entered;
    }
    const joined = await membershipIn(workspace, person);
    if (!joined) throw missing();
    const name = (person.kind === "human" && joined.name) || person.name;
    return { ...entered, name, selectedWorkspaceRole: joined.role };
  }

  async function readJoined(person: Person) {
    if (!hasOthers) return [];
    return orm
      .select({
        id: workspaces.id,
        name: workspaces.name,
        role: workspace_members.role,
      })
      .from(workspaces)
      .innerJoin(
        workspace_members,
        eq(workspace_members.workspace_id, workspaces.id),
      )
      .where(
        and(
          eq(workspace_members.participant_id, memberOf(person)),
          ne(workspaces.id, HOME),
          isKept,
        ),
      )
      .orderBy(asc(workspaces.name), asc(workspaces.id));
  }
  async function list(me: Person) {
    const joined = await readJoined(me);
    const [home] = await orm
      .select({ name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.id, HOME));
    const homeItem = { id: HOME, name: home?.name || HOME_NAME };
    if (!isPlatformAdmin(me)) {
      const role = Number(me.is_admin) === 1 ? "admin" : "member";
      return [...(isInHome(me) ? [{ ...homeItem, role }] : []), ...joined];
    }
    const others = hasOthers
      ? await orm
          .select({ id: workspaces.id, name: workspaces.name })
          .from(workspaces)
          .where(ne(workspaces.id, HOME))
          .orderBy(asc(workspaces.name), asc(workspaces.id))
      : [];
    const asAdmin = (
      item: { id: string; name: string },
      isJoined: boolean,
    ) => ({
      ...item,
      role: "admin",
      ...(isJoined ? {} : { joined: false }),
    });
    return [
      asAdmin(homeItem, isInHome(me)),
      ...others.map((item) =>
        asAdmin(
          item,
          joined.some(({ id }) => id === item.id),
        ),
      ),
    ];
  }
  function readName(value: unknown) {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || [...name].length > MAX_NAME || /[\r\n]/.test(name))
      throw invalid("工作區名稱須為 1～60 字");
    return name;
  }
  async function assertNameFree(name: string) {
    const shown = sql`COALESCE(NULLIF(${workspaces.name}, ''), ${HOME_NAME})`;
    const isTaken = sql`LOWER(${shown}) = LOWER(${name})`;
    if (await orm.$count(workspaces, isTaken))
      throw new ApiError(
        409,
        "DUPLICATE_WORKSPACE",
        "同名的工作區已經有了，請換一個名稱",
      );
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/workspaces", async (c) => {
      const me = c.get("me");
      return c.json({
        items: await list(me),
        currentWorkspaceId: workspaceOf(me),
        canCreate: await canCreate(me),
      });
    })
    .post("/api/workspaces", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      if (!isPlatformAdmin(me))
        throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能建立工作區");
      const name = readName((await readJson(c.req.raw)).name);
      await assertNameFree(name);
      await requireReauth(me);
      const id = randId("ws");
      const role = "admin";
      await db.batch([
        asStatement(orm.insert(workspaces).values({ id, name })),
        asStatement(
          orm
            .insert(workspace_members)
            .values({ workspace_id: id, participant_id: me.id, role }),
        ),
      ]);
      return c.json({ id, name, role }, 201);
    })
    .get("/api/workspaces/:id/member-candidates", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      if (workspaceOf(me) !== id || id === HOME) return c.json({ items: [] });
      await requireAdmin(c.get("ctx"), me, "查看可加入的工作區成員");
      const items = await orm
        .select({
          participantId: participants.id,
          name: participants.name,
          memberType: participants.kind,
          role: participants.role,
        })
        .from(participants)
        .where(
          and(
            eq(participants.status, "active"),
            eq(participants.kind, "human"),
            notExists(
              orm
                .select({ id: workspace_members.participant_id })
                .from(workspace_members)
                .where(
                  and(
                    eq(workspace_members.workspace_id, id),
                    eq(workspace_members.participant_id, participants.id),
                    isKept,
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(participants.name));
      return c.json({ items });
    })
    .post("/api/workspaces/:id/members", async (c) => {
      const me = c.get("me");
      const id = c.req.param("id");
      if (workspaceOf(me) !== id || id === HOME) throw missing();
      await requireAdmin(c.get("ctx"), me, "加入工作區成員");
      const { participantId } = await readJson(c.req.raw);
      const [person] = await orm
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.id, String(participantId || "")),
            eq(participants.kind, "human"),
            eq(participants.status, "active"),
          ),
        );
      if (!person) throw missing();
      const role = "member";
      if (!(await orm.$count(workspace_members, isMemberRow(id, person.id))))
        await db.batch([
          asStatement(
            orm
              .insert(workspace_members)
              .values({ workspace_id: id, participant_id: person.id, role })
              .onConflictDoUpdate({
                target: [
                  workspace_members.workspace_id,
                  workspace_members.participant_id,
                ],
                set: { role },
                setWhere: eq(workspace_members.role, REMOVED),
              }),
          ),
          writes.record(writes.event(me, "workspace.member_add", person.id)),
        ]);
      return c.json({ ok: true, participantId: person.id, role });
    });
  return { routes, select, isMember };
}
