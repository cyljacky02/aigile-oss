// 專案的成員：看名單、加入、改權限、移出，和每個人在專案裡的角色
import { Hono } from "hono";
import {
  ApiError,
  invalid,
  type ApiEnv,
  type ByProject,
  type People,
  type Person,
  type ReadJson,
  type RequestScope,
} from "../api.ts";
import type { Orm } from "../db/client.ts";
import { project_events } from "../db/schema.ts";
import type { MemberChange, MemberMatrix } from "./member-matrix.ts";
import { isMember, type Membership } from "./membership.ts";
import type { Project } from "../projects/project-names.ts";

const ROLES = ["admin", "member", "viewer"] as const;
/** admin 是專案負責人、viewer 是唯讀 */
type Role = (typeof ROLES)[number];
type Entry = { id: string } & (
  { operation: "add" | "edit"; role: Role } | { operation: "remove" }
);
interface Deps {
  orm: Orm;
  readJson: ReadJson;
  nowIso(): string;
  requireHuman(me: Person): void;
  requireAdmin(ctx: RequestScope, me: Person): Promise<void>;
  /** 是這個專案的成員 */
  requireAccess(
    ctx: RequestScope,
    me: Person,
    project: string,
  ): Promise<unknown>;
  requireManage(
    ctx: RequestScope,
    me: Person,
    project: string,
  ): Promise<unknown>;
  canManage(me: Person, project: string): boolean;
  isWorkspaceAdmin(person: Person): boolean;
  isPlatformAdmin(person: Person): boolean;
  adminOf: { is(people: People, person: Person): boolean };
  /** 屬於操作者目前的工作區 */
  isInWorkspace(me: Person, person: Person): Promise<boolean>;
  peopleMap(ctx: RequestScope, ids?: string[]): Promise<People>;
  loadProjects(): Promise<unknown>;
  rows(): Project[];
  PROJECTS: string[];
  nameOf(project: string): string;
  listOf(person: Person): string[];
  projectsOf(person: Person): string[];
  access: {
    leaders(): Promise<ByProject<string[]>>;
    readOnly(): Promise<ByProject<string[]>>;
    personRoles(): Promise<Record<string, ByProject<string> | undefined>>;
    savePersonRoles(
      roles: Record<string, ByProject<string> | undefined>,
    ): Promise<unknown>;
  };
  memberRole(person: Person, project: string): Role;
  memberTitle(person: Person, project: string): string;
  /** 在每個專案的角色 */
  projectRolesOf(person: Person): object | undefined;
  readRole(value: unknown): string;
  identity(person: Person, people: People): object;
  membership: Membership;
  matrix: MemberMatrix;
  respond(ctx: RequestScope, extra?: object): Promise<object>;
}

function readRoleName(value: unknown): Role {
  const role = ROLES.find((name) => name === value);
  if (!role) throw invalid("專案角色須為 admin、member 或 viewer");
  return role;
}
const missing = () => new ApiError(404, "NOT_FOUND", "找不到成員");

export function projectMembers({
  orm,
  readJson,
  nowIso,
  requireHuman,
  requireAdmin,
  requireAccess,
  requireManage,
  canManage,
  isWorkspaceAdmin,
  isPlatformAdmin,
  adminOf,
  isInWorkspace,
  peopleMap,
  loadProjects,
  rows,
  PROJECTS,
  nameOf,
  listOf,
  projectsOf,
  access,
  memberRole,
  memberTitle,
  projectRolesOf,
  readRole,
  identity,
  membership,
  matrix,
  respond,
}: Deps) {
  const isAnyAdmin = (person: Person) =>
    isWorkspaceAdmin(person) || isPlatformAdmin(person);
  /** memberRole 看的是讀進來的名單，要先確認是最新的 */
  const loadRoles = () => Promise.all([access.leaders(), access.readOnly()]);
  async function view(ctx: RequestScope, project: string) {
    await Promise.all([loadRoles(), access.personRoles()]);
    const people = await peopleMap(ctx);
    const members = [...people.values()].filter(
      (person) => isMember(person) && listOf(person).includes(project),
    );
    return {
      project,
      members: members.map((person) => ({
        ...identity(person, people),
        role: memberRole(person, project),
        title: memberTitle(person, project),
      })),
    };
  }

  // ---------- 加入、改權限、移出 ----------
  async function openEntry(
    me: Person,
    project: string,
    entry: Entry,
    people: People,
  ) {
    const person = people.get(entry.id);
    if (!isMember(person) || !(await isInWorkspace(me, person)))
      throw missing();
    const isIn = projectsOf(person).includes(project);
    if (entry.operation === "add" ? isIn : !isIn)
      throw new ApiError(
        isIn ? 409 : 404,
        isIn ? "ALREADY_MEMBER" : "NOT_MEMBER",
        "成員資格已變更，請重新讀取",
      );
    if (person.id !== me.id && isAnyAdmin(person) && !isAnyAdmin(me))
      throw new ApiError(
        403,
        "NOT_ADMIN",
        "專案管理員不能修改平台或工作區管理員的權限",
      );
    if (
      person.kind === "ai" &&
      entry.operation !== "remove" &&
      entry.role !== "member"
    )
      throw invalid("AI 的唯讀權限沿用所屬人類，也不能當管理員");
    return person;
  }
  async function edit(
    ctx: RequestScope,
    me: Person,
    project: string,
    entries: Entry[],
    dryRun: boolean,
  ) {
    const [leaders, readOnly] = await loadRoles();
    const ids = entries.map(({ id }) => id);
    const people = await peopleMap(ctx, ids);
    const changes = new Map<string, MemberChange>();
    const without = (person: Person) =>
      projectsOf(person).filter((id) => id !== project);
    for (const entry of entries) {
      const person = await openEntry(me, project, entry, people);
      const { id } = person;
      if (entry.operation === "remove") {
        changes.set(id, { id, projects: without(person) });
        for (const ai of people.values())
          if (
            ai.kind === "ai" &&
            ai.status === "active" &&
            ai.owner_id === id &&
            listOf(ai).includes(project)
          )
            changes.set(ai.id, {
              id: ai.id,
              projects: without(ai),
              allowEmpty: true,
            });
        continue;
      }
      // 其他專案的負責人、唯讀照舊
      const listed = (lists: ByProject<string[]>, isOn: boolean) =>
        PROJECTS.filter((other) =>
          other === project ? isOn : lists[other]?.includes(id),
        );
      changes.set(id, {
        id,
        ...(entry.operation === "add"
          ? { projects: [...projectsOf(person), project] }
          : {}),
        ...(person.kind === "human"
          ? {
              leaderOf: listed(leaders, entry.role === "admin"),
              readOnlyIn: listed(readOnly, entry.role === "viewer"),
            }
          : {}),
      });
    }
    const body = { changes: [...changes.values()], dryRun };
    return matrix.change(ctx, me, body, project);
  }
  /** 整份名單：沒列到的人移出這個專案 */
  async function planList(ctx: RequestScope, project: string, ids: unknown[]) {
    const wanted = new Set(ids.map(String));
    const changes = [];
    for (const person of (await peopleMap(ctx)).values()) {
      if (!isMember(person)) continue;
      const current = membership.activeOf(person);
      const isIn = current.includes(project);
      if (isIn === wanted.has(person.id)) continue;
      const next = PROJECTS.filter((id) =>
        id === project ? !isIn : current.includes(id),
      );
      if (!next.length)
        throw new ApiError(
          400,
          "NEEDS_ONE_PROJECT",
          `${person.name} 只屬於這個專案，移出後就沒有任何專案；請先把他加入別的專案。`,
        );
      changes.push({ id: person.id, projects: next });
    }
    return changes;
  }

  // ---------- 專案裡的角色 ----------
  /** 管理員、那個專案的負責人、本人能改 */
  async function setRoles(
    ctx: RequestScope,
    me: Person,
    id: string,
    given: () => Promise<unknown>,
  ) {
    await loadProjects();
    const leaders = await access.leaders();
    const saved = await access.personRoles();
    const people = await peopleMap(ctx, [id]);
    const target = people.get(id);
    if (!isMember(target) || target.kind !== "human")
      throw new ApiError(
        404,
        "NOT_FOUND",
        "找不到這位人類成員（AI 的角色在「我的 AI」改）",
      );
    const roles = await given();
    if (!roles || typeof roles !== "object" || Array.isArray(roles))
      throw invalid('roles 需為物件，例如 {"預設專案":"PO"}');
    const { name } = target;
    const mayAlways = adminOf.is(people, me) || me.id === id;
    const next: ByProject<string> = { ...saved[id] };
    const changed: [project: string, role: string][] = [];
    for (const [project, value] of Object.entries(roles)) {
      const where = nameOf(project);
      if (!projectsOf(target).includes(project))
        throw invalid(`${name} 不在「${where}」，不能設那個專案的角色`);
      if (!mayAlways && !leaders[project]?.includes(me.id))
        throw new ApiError(
          403,
          "NOT_PROJECT_LEADER",
          `只有管理員、「${where}」的專案負責人或 ${name} 本人能改他在這個專案的角色。`,
        );
      const role = readRole(value);
      if ((next[project] || "") === role) continue;
      if (role) next[project] = role;
      else delete next[project];
      changed.push([project, role]);
    }
    if (changed.length) {
      await access.savePersonRoles({ ...saved, [id]: next });
      const at = nowIso();
      await orm.insert(project_events).values(
        changed.map(([project, role]) => ({
          project_id: project,
          at,
          actor_id: me.id,
          text: `${me.name} 把 ${name} 的角色設為「${role || "未設定"}」`,
        })),
      );
    }
    return { participantId: id, projectRoles: projectRolesOf(target) };
  }

  const MEMBERS = "/api/projects/:id/members";
  const routes = new Hono<ApiEnv>()
    .get(MEMBERS, async (c) => {
      const me = c.get("me");
      const project = c.req.param("id");
      await requireAccess(c.get("ctx"), me, project);
      const list = await view(c.get("ctx"), project);
      return c.json({ ...list, canManage: canManage(me, project) });
    })
    .post(MEMBERS, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      await requireManage(ctx, me, project);
      const body = await readJson(c.req.raw);
      const role = readRoleName(body.role ?? "member");
      const ids: unknown[] = Array.isArray(body.participantIds)
        ? body.participantIds
        : [body.participantId];
      if (!ids.length || ids.some((id) => typeof id !== "string" || !id))
        throw invalid("請提供有效成員 ID");
      const added = [...new Set(ids as string[])];
      const entries = added.map((id) => ({
        id,
        operation: "add" as const,
        role,
      }));
      await edit(ctx, me, project, entries, false);
      return c.json({ ...(await view(ctx, project)), added }, 201);
    })
    .put(MEMBERS, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      await requireAdmin(ctx, me);
      await loadProjects();
      const project = rows().find(({ id }) => id === c.req.param("id"));
      if (!project) throw new ApiError(404, "NOT_FOUND", "找不到這個專案");
      if (project.archived)
        throw new ApiError(
          409,
          "PROJECT_ARCHIVED",
          "專案已封存，請先還原再調整成員",
        );
      const body = await readJson(c.req.raw);
      if (!Array.isArray(body.memberIds)) throw invalid("memberIds 需為陣列");
      const changes = await planList(ctx, project.id, body.memberIds);
      const dryRun = body.dryRun === true;
      const impact = await membership.change(ctx, me, changes, { dryRun });
      return c.json(await respond(ctx, { dryRun, impact }));
    })
    .put(`${MEMBERS}/:pid`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      const id = c.req.param("pid");
      await requireManage(ctx, me, project);
      const body = await readJson(c.req.raw);
      const role = readRoleName(body.role);
      const dryRun = body.dryRun === true;
      await loadRoles();
      const person = (await peopleMap(ctx, [id])).get(id);
      if (!person) throw missing();
      const previousRole = memberRole(person, project);
      const entry = { id, operation: "edit" as const, role };
      const { roChanges } = await edit(ctx, me, project, [entry], dryRun);
      return c.json({
        project,
        participantId: id,
        role,
        previousRole,
        dryRun,
        returnedCards: roChanges.flatMap(({ returnedCards }) => returnedCards),
      });
    })
    .delete(`${MEMBERS}/:pid`, async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const project = c.req.param("id");
      const id = c.req.param("pid");
      await requireManage(ctx, me, project);
      const dryRun = (await readJson(c.req.raw)).dryRun === true;
      const entry = { id, operation: "remove" as const };
      const { impact } = await edit(ctx, me, project, [entry], dryRun);
      return c.json({
        project,
        participantId: id,
        removed: !dryRun,
        dryRun,
        returnedCards: impact.flatMap(({ returnedCards }) => returnedCards),
        ais: impact.filter(({ participantId }) => participantId !== id),
      });
    })

    .put("/api/participants/:id/projects", async (c) => {
      const me = c.get("me");
      const ctx = c.get("ctx");
      const id = c.req.param("id");
      await requireAdmin(ctx, me);
      const { projects, dryRun } = await readJson(c.req.raw);
      const change = [{ id, projects }];
      const isTrial = dryRun === true;
      const impact = await membership.change(ctx, me, change, {
        dryRun: isTrial,
      });
      if (isTrial) return c.json({ dryRun: true, impact });
      const people = await peopleMap(ctx, [id]);
      const person = people.get(id) as Person;
      return c.json({ ...identity(person, people), impact });
    })
    .put("/api/participants/:id/project-roles", async (c) => {
      const me = c.get("me");
      requireHuman(me);
      const given = async () => (await readJson(c.req.raw)).roles;
      const id = c.req.param("id");
      return c.json(await setRoles(c.get("ctx"), me, id, given));
    })
    .put("/api/members/matrix", async (c) =>
      c.json(
        await matrix.put(c.get("ctx"), c.get("me"), await readJson(c.req.raw)),
      ),
    );
  return { routes };
}
