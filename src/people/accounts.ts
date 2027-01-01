// 帳號：名冊、成員清單，和停用、恢復。停用只有平台管理員能做
import {
  and,
  desc,
  eq,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Hono, type Context } from "hono";
import { HOME, type AdminConditions } from "../access/admin-conditions.ts";
import { isChanged, type AdminWrites } from "../access/admin-writes.ts";
import {
  ApiError,
  type ApiEnv,
  type People,
  type Person,
  type RequestScope,
} from "../api.ts";
import { readSettingsOf } from "../app-settings.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  devices,
  pair_codes,
  participants,
  project_creation_requests,
  workspace_members,
  workspaces,
} from "../db/schema.ts";
import type { Project } from "../projects/project-names.ts";

/** 選了工作區的人，管理員資格看那個工作區 */
type Selected = Person & {
  selectedWorkspaceId?: string;
  selectedWorkspaceRole?: string;
};
interface PublicPerson {
  participantId: string;
  projects?: string[];
  projectRoles?: Record<string, string>;
  needsLogin?: boolean;
}
interface Deps {
  orm: Orm;
  nowIso(): string;
  requireReauth(me: Person): Promise<unknown>;
  isWorkspaceAdmin(person: Person): boolean;
  isPlatformAdmin(person: Person): boolean;
  /** 沒有人標成管理員時，最早加入的人也算 */
  adminOf: {
    is(people: People, person: Person): boolean;
    ids(people: People): Set<string>;
  };
  workspaceOf(person: Person): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  /** 專案、負責人、唯讀、專案角色都讀好；fresh：確認是最新的 */
  loadAccess(fresh: boolean): Promise<unknown>;
  rows(): Project[];
  nameOf(project: string): string;
  canDiscover(project: Project, me: Person): boolean;
  projectsOf(person: Person): string[];
  /** 不是每個專案都看得到 */
  isIsolated(me: Person): boolean;
  seesPerson(me: Person, person: Person): boolean;
  memberRole(person: Person, project: string): "admin" | "member" | "viewer";
  memberTitle(person: Person, project: string): string;
  isOnline(person: Person): boolean;
  identity(person: Person, people: People): { projects: string[] };
  publicView(person: Person, people: People): PublicPerson;
  /** 畫面選了專案時，角色換成在那個專案的 */
  forProject(
    items: PublicPerson[],
    project: string | null,
    admins: Set<string>,
  ): PublicPerson[];
  /** 這個人能幫誰重設登入 */
  resettableIds(me: Person): Promise<Set<string>>;
  assertNameFree(person: Person): Promise<void>;
  /** 一組沒人知道的 Token，存進資料庫的樣子 */
  deadToken(): Promise<string>;
  conditions: AdminConditions;
  writes: Pick<AdminWrites, "assertEvent" | "event" | "together">;
  forgetPeople(ctx: RequestScope): void;
  dropPerson(id: string): void;
  notifyRequests(ctx: RequestScope, me: Person): Promise<void>;
}

const nextVersion = sql`${participants.version} + 1`;

export function accounts({
  orm,
  nowIso,
  requireReauth,
  isWorkspaceAdmin,
  isPlatformAdmin,
  adminOf,
  workspaceOf,
  peopleMap,
  loadAccess,
  rows,
  nameOf,
  canDiscover,
  projectsOf,
  isIsolated,
  seesPerson,
  memberRole,
  memberTitle,
  isOnline,
  identity,
  publicView,
  forProject,
  resettableIds,
  assertNameFree,
  deadToken,
  conditions,
  writes,
  forgetPeople,
  dropPerson,
  notifyRequests,
}: Deps) {
  /** 匯入之後還沒重設登入的人 */
  const readNeedsLogin = async () =>
    new Set((await readSettingsOf(orm, "relogin")).keys());

  // ---------- 名冊 ----------
  async function peopleIn(workspace: string, people: People) {
    if (workspace === HOME)
      return [...people.values()].filter(
        (person) => person.kind !== "system" && workspaceOf(person) === HOME,
      ) as Selected[];
    const memberships = await orm
      .select()
      .from(workspace_members)
      .where(eq(workspace_members.workspace_id, workspace));
    return memberships.flatMap(({ participant_id, role, display_name }) => {
      const person = people.get(participant_id);
      return person
        ? [
            {
              ...person,
              name: display_name || person.name,
              selectedWorkspaceId: workspace,
              selectedWorkspaceRole: role,
            },
          ]
        : [];
    });
  }
  const isRemoved = (person: Selected) =>
    person.selectedWorkspaceRole
      ? person.selectedWorkspaceRole === "removed"
      : !!person.workspace_removed_at;
  const rolesOf = (person: Person) => ({
    workspaceRole: isWorkspaceAdmin(person) ? "admin" : "member",
    platformRole: isPlatformAdmin(person) ? "admin" : "none",
  });
  async function roster(ctx: RequestScope, me: Person) {
    await loadAccess(true);
    const people = await peopleMap(ctx);
    const here = await peopleIn(workspaceOf(me), people);
    const isPlatform = isPlatformAdmin(me);
    const isAdmin = isPlatform || isWorkspaceAdmin(me);
    const mayReset =
      isAdmin || (workspaceOf(me) === HOME && adminOf.is(people, me));
    const [resettable, needsLogin] = mayReset
      ? await Promise.all([resettableIds(me), readNeedsLogin()])
      : [new Set<string>(), new Set<string>()];
    const visible = new Set(
      rows()
        .filter((project) => !project.archived && canDiscover(project, me))
        .map(({ id }) => id),
    );
    const members = here
      .filter((person) => person.status === "active" && !isRemoved(person))
      .map((person) => {
        const { projects, ...info } = identity(person, people);
        return {
          ...info,
          status: "active",
          ...rolesOf(person),
          canResetLogin: resettable.has(person.id),
          ...(person.kind === "human" && needsLogin.has(person.id)
            ? { needsLogin: true }
            : {}),
          isOnline: isOnline(person),
          joinedAt: person.created_at,
          memberships: projects
            .filter((project) => visible.has(project))
            .map((project) => ({
              project,
              projectName: nameOf(project),
              role: memberRole(person, project),
              title: memberTitle(person, project),
            })),
        };
      });
    const all = here
      .filter(({ kind, status }) => kind === "human" && status !== "deleted")
      .map((person) => ({
        participantId: person.id,
        name: person.name,
        accountStatus: person.status,
        workspaceStatus: isRemoved(person) ? "removed" : person.status,
        ...rolesOf(person),
        joinedAt: person.created_at,
      }));
    return {
      members,
      can: {
        assignWorkspaceAdmin: isAdmin,
        assignPlatformAdmin: isPlatform,
        manageAccounts: isPlatform,
        removeMember: isAdmin,
      },
      ...(isAdmin
        ? {
            removed: all.filter(
              ({ workspaceStatus }) => workspaceStatus === "removed",
            ),
          }
        : {}),
      ...(isPlatform ? { accounts: all } : {}),
    };
  }
  async function list(ctx: RequestScope, me: Person, project: string | null) {
    await loadAccess(false);
    const people = await peopleMap(ctx);
    const items = [...people.values()]
      .filter(
        (person) =>
          person.status === "active" &&
          person.kind !== "system" &&
          seesPerson(me, person),
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((person) => publicView(person, people));
    if (adminOf.is(people, me)) {
      const needsLogin = await readNeedsLogin();
      for (const item of items)
        if (needsLogin.has(item.participantId)) item.needsLogin = true;
    }
    // 別人的專案，只列自己也在的，不透露其他專案
    if (isIsolated(me)) {
      const mine = projectsOf(me);
      for (const item of items) {
        if (item.participantId === me.id) continue;
        item.projects = (item.projects ?? []).filter((id) => mine.includes(id));
        if (item.projectRoles)
          item.projectRoles = Object.fromEntries(
            Object.entries(item.projectRoles).filter(([id]) =>
              mine.includes(id),
            ),
          );
      }
    }
    return { items: forProject(items, project, adminOf.ids(people)) };
  }

  // ---------- 停用、恢復 ----------
  async function openTarget(c: Context<ApiEnv>) {
    const me = c.get("me");
    if (!isPlatformAdmin(me))
      throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能停用或恢復成員");
    const target = await read(c.req.param("id") ?? "");
    if (target?.kind !== "human" || target.status === "deleted")
      throw new ApiError(404, "NOT_FOUND", "找不到這位人類成員");
    if (target.id === me.id)
      throw new ApiError(
        400,
        "SELF",
        "不能停用自己；要離開請先把管理員交給別人。",
      );
    return target;
  }
  async function read(id: string) {
    const [person] = await orm
      .select()
      .from(participants)
      .where(eq(participants.id, id));
    return person as Person | undefined;
  }
  /** 改完重讀的樣子 */
  async function view(ctx: RequestScope, id: string) {
    return publicView((await read(id)) as Person, await peopleMap(ctx));
  }
  /** 他是唯一管理員的工作區（預設以外）；停用他就沒有人管了 */
  function onlyAdminSomewhere(id: string) {
    const peer = alias(workspace_members, "peer");
    const peers = orm
      .select({ id: peer.participant_id })
      .from(peer)
      .innerJoin(participants, eq(participants.id, peer.participant_id))
      .where(
        and(
          eq(peer.workspace_id, workspace_members.workspace_id),
          ne(peer.participant_id, id),
          eq(peer.role, "admin"),
          eq(participants.status, "active"),
          eq(participants.kind, "human"),
        ),
      );
    return orm
      .select({ id: workspace_members.workspace_id })
      .from(workspace_members)
      .where(
        and(
          eq(workspace_members.participant_id, id),
          eq(workspace_members.role, "admin"),
          notExists(peers),
        ),
      );
  }
  /** 所有裝置登出、配對碼作廢，他的 AI 也要重發 Token 才能再用。卡片、訊息都留著 */
  async function disable(ctx: RequestScope, me: Person, target: Person) {
    const { id } = target;
    const at = nowIso();
    const [ais, memberships] = await Promise.all([
      orm
        .select({ id: participants.id })
        .from(participants)
        .where(
          and(
            eq(participants.owner_id, id),
            eq(participants.kind, "ai"),
            ne(participants.status, "deleted"),
          ),
        ),
      orm
        .select({ workspace: workspace_members.workspace_id })
        .from(workspace_members)
        .where(
          and(
            eq(workspace_members.participant_id, id),
            ne(workspace_members.role, "removed"),
          ),
        ),
    ]);
    const others = new Set([
      target.workspace_id,
      ...memberships.map(({ workspace }) => workspace),
    ]);
    others.delete(HOME);
    // 他在的每個工作區都排隊。固定順序，兩個人同時做才不會互相等
    const queue = [...others].sort().map((workspace) =>
      asStatement(
        orm
          .update(workspaces)
          .set({ revision: sql`${workspaces.revision} + 1` })
          .where(eq(workspaces.id, workspace)),
      ),
    );
    const mayDisable = and(
      conditions.platformAdmin(me.id),
      conditions.somePerson(
        eq(participants.id, id),
        or(
          eq(participants.is_admin, 0),
          conditions.anotherHomeAdmin(target.workspace_id, id),
        ),
        or(
          ne(participants.platform_role, "admin"),
          conditions.anotherPlatformAdmin(id),
        ),
      ),
      notExists(onlyAdminSomewhere(id)),
    ) as SQL;
    const tokens = await Promise.all(ais.map(deadToken));
    try {
      await writes.together(HOME, [
        ...queue,
        writes.assertEvent(
          mayDisable,
          writes.event(me, "account.disable", id, null, {}, at, HOME),
        ),
        asStatement(
          orm
            .update(participants)
            .set({
              status: "disabled",
              token: await deadToken(),
              is_admin: 0,
              updated_at: at,
              version: nextVersion,
            })
            .where(eq(participants.id, id)),
        ),
        asStatement(
          orm
            .update(devices)
            .set({ revoked_at: Date.now() })
            .where(
              and(eq(devices.participant_id, id), isNull(devices.revoked_at)),
            ),
        ),
        asStatement(
          orm.delete(pair_codes).where(eq(pair_codes.participant_id, id)),
        ),
        asStatement(
          orm
            .update(project_creation_requests)
            .set({
              status: "cancelled",
              decided_reason: "申請人帳號已停用",
              decided_at: at,
              decided_by: me.id,
            })
            .where(
              and(
                eq(project_creation_requests.requester_id, id),
                eq(project_creation_requests.status, "pending"),
              ),
            ),
        ),
        ...ais.map((ai, i) =>
          asStatement(
            orm
              .update(participants)
              .set({ token: tokens[i], token_expires_at: 1, updated_at: at })
              .where(eq(participants.id, ai.id)),
          ),
        ),
      ]);
    } catch (error) {
      if (!isChanged(error)) throw error;
      throw new ApiError(
        409,
        "ADMIN_REQUIRED",
        "不能停用最後一位管理員，或權限已變更",
      );
    }
    forgetPeople(ctx);
    for (const person of [target, ...ais]) dropPerson(person.id);
    for (const workspace of [HOME, ...others])
      await notifyRequests(ctx, {
        ...me,
        selectedWorkspaceId: workspace,
      } as Selected);
    console.log(`成員已停用：${target.name}（${me.name} 操作）`);
    return ais.length;
  }

  const routes = new Hono<ApiEnv>()
    .get("/api/roster", async (c) =>
      c.json(await roster(c.get("ctx"), c.get("me"))),
    )
    .get("/api/participants", async (c) => {
      const project = new URL(c.req.url).searchParams.get("project");
      return c.json(await list(c.get("ctx"), c.get("me"), project));
    })
    .get("/api/participants/disabled", async (c) => {
      if (!isPlatformAdmin(c.get("me")))
        throw new ApiError(403, "NOT_ADMIN", "只有平台管理員能管理平台設定");
      const people = await peopleMap(c.get("ctx"));
      const disabled = await orm
        .select()
        .from(participants)
        .where(
          and(
            eq(participants.kind, "human"),
            eq(participants.status, "disabled"),
          ),
        )
        .orderBy(desc(participants.updated_at));
      return c.json({
        items: disabled.map((person) => publicView(person as Person, people)),
      });
    })
    .post("/api/participants/:id/disable", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const target = await openTarget(c);
      if (target.status === "disabled")
        return c.json({
          participant: publicView(target, await peopleMap(ctx)),
          alreadyDisabled: true,
        });
      await requireReauth(me);
      const revokedAiTokens = await disable(ctx, me, target);
      return c.json({
        participant: await view(ctx, target.id),
        revokedAiTokens,
      });
    })
    .post("/api/participants/:id/enable", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const target = await openTarget(c);
      const { id, name } = target;
      if (target.status !== "disabled")
        return c.json({
          participant: publicView(target, await peopleMap(ctx)),
          alreadyActive: true,
        });
      await assertNameFree(target).catch(() => {
        throw new ApiError(
          409,
          "NAME_TAKEN",
          `已經有人叫「${name}」，先請對方改名再恢復。`,
        );
      });
      const at = nowIso();
      const isDisabled = and(
        eq(participants.id, id),
        eq(participants.status, "disabled"),
      );
      const stillDisabled = sql`EXISTS ${orm.select({ id: participants.id }).from(participants).where(isDisabled)}`;
      await writes.together(HOME, [
        writes.assertEvent(
          and(conditions.platformAdmin(me.id), stillDisabled) as SQL,
          writes.event(me, "account.enable", id, null, {}, at, HOME),
        ),
        asStatement(
          orm
            .update(participants)
            .set({ status: "active", updated_at: at, version: nextVersion })
            .where(eq(participants.id, id)),
        ),
      ]);
      forgetPeople(ctx);
      return c.json({ participant: await view(ctx, id) });
    });
  return { routes };
}
