// 誰能管理：工作區管理員、專案負責人。錯誤代碼和檢查順序前端都在用，不要換
import { ApiError, type People, type RequestScope } from "../api.ts";
import type { PermissionLists } from "./permission-lists.ts";
import type { ProjectRows } from "../projects/project-rows.ts";
import type { ProjectVisibility } from "./project-visibility.ts";
import type { readOnlyRules } from "./read-only.ts";
import {
  adminOf,
  isPlatformAdmin,
  isWorkspaceAdmin,
  type Someone,
  workspaceOf,
} from "./workspace-admins.ts";

type Scope = Partial<RequestScope>;
interface Deps {
  peopleMap(ctx: Scope): Promise<People>;
  projects: Pick<ProjectRows, "find" | "load">;
  visibility: Pick<
    ProjectVisibility,
    | "listOf"
    | "canDiscover"
    | "requireDiscoverable"
    | "isolatedFrom"
    | "projectsOf"
  >;
  lists: Pick<PermissionLists, "leaders" | "readOnly" | "leads" | "ledBy">;
  readOnly: Pick<ReturnType<typeof readOnlyRules>, "isIn" | "denied">;
  /** 有跨專案角色 */
  isCross(person: Someone): boolean;
}

export function requireHuman({ kind }: Pick<Someone, "kind">) {
  if (kind !== "human")
    throw new ApiError(403, "FORBIDDEN", "此操作僅限人類成員");
}

export function projectManagers({
  peopleMap,
  projects: { find, load: loadProjects },
  visibility,
  lists,
  readOnly,
  isCross,
}: Deps) {
  const { listOf, canDiscover, requireDiscoverable } = visibility;
  const { isolatedFrom, projectsOf } = visibility;
  const notFound = () => new ApiError(404, "NOT_FOUND", "找不到這個專案");
  /** 預設工作區的資格看成員表：請求裡的可能是舊的 */
  async function isAdminHere(ctx: Scope, me: Someone) {
    if (workspaceOf(me) !== "default") return isWorkspaceAdmin(me);
    const caller = (await peopleMap(ctx)).get(me.id);
    return isWorkspaceAdmin(caller) || isPlatformAdmin(caller);
  }
  async function requireAdmin(
    ctx: Scope,
    me: Someone,
    what = "管理專案與成員所屬專案",
  ) {
    if (await isAdminHere(ctx, me)) return;
    if (workspaceOf(me) !== "default")
      throw new ApiError(403, "NOT_ADMIN", `只有這個工作區的管理員能${what}。`);
    if (!adminOf.is(await peopleMap(ctx), me))
      throw new ApiError(403, "NOT_ADMIN", `只有工作區管理員能${what}。`);
  }
  /** 改名、封存、還原。永久刪除、跨專案角色、邀請、帳號只限管理員 */
  async function requireAdminOrLeader(
    ctx: Scope,
    me: Someone,
    project: string,
    what: string,
  ) {
    requireHuman(me);
    await loadProjects("fresh");
    requireDiscoverable(find(project), me);
    await Promise.all([lists.leaders.load(true), lists.readOnly.load(true)]);
    if (readOnly.isIn(me, project)) throw readOnly.denied(me, project);
    if (!listOf(me).includes(project) || !lists.leads(me.id, project))
      await requireAdmin(ctx, me, what);
  }
  /** 打開一個專案；manage 是要能管理它 */
  async function projectAccess(
    ctx: Scope,
    me: Someone,
    id: string,
    manage = false,
  ) {
    await loadProjects("fresh");
    const project = requireDiscoverable(find(id), me);
    if (manage) await requireAdminOrLeader(ctx, me, id, "管理專案");
    else if (!listOf(me).includes(id))
      throw new ApiError(403, "PROJECT_FORBIDDEN", "你不屬於這個專案");
    return project;
  }
  async function requireManageMembers(ctx: Scope, me: Someone, id: string) {
    const { archived } = await projectAccess(ctx, me, id, true);
    if (archived) throw new ApiError(409, "PROJECT_ARCHIVED", "專案已封存");
  }
  /** 程式庫、專案設定：管理員或負責人；denied 是不行時要說的話 */
  async function openForLead(
    ctx: Scope,
    me: Someone,
    id: string,
    denied: (projectName: string) => string,
  ) {
    requireHuman(me);
    await loadProjects(true);
    const project = find(id);
    if (!project) throw notFound();
    const people = await peopleMap(ctx);
    await lists.leaders.load(true);
    if (!adminOf.is(people, me) && !lists.ledBy(me.id).includes(id))
      throw new ApiError(403, "NOT_ADMIN", denied(project.name));
    return project;
  }
  /** 畫面要不要顯示管理的按鈕。用記憶體裡的名單 */
  const canManageProject = (me: Someone, project: string) =>
    me.kind === "human" &&
    !readOnly.isIn(me, project) &&
    (isWorkspaceAdmin(me) ||
      isPlatformAdmin(me) ||
      (listOf(me).includes(project) && lists.leads(me.id, project)));
  async function isLead(me: Someone, project: string) {
    return !!(await lists.leaders.load())[project]?.includes(me.id);
  }
  /** 知識庫、流程、審查這些設定：管理員或這個專案的負責人 */
  async function isManager(ctx: Scope, me: Someone, id: string) {
    if (me.kind !== "human") return false;
    const project = find(id);
    if (project && !canDiscover(project, me)) return false;
    return (
      (await isAdminHere(ctx, me)) ||
      (workspaceOf(me) === "default" && adminOf.is(await peopleMap(ctx), me)) ||
      isLead(me, id)
    );
  }
  /** 哪些專案的角色他能管 */
  async function roleManagerOf(ctx: Scope, me: Someone) {
    const isAdmin = adminOf.is(await peopleMap(ctx), me);
    await lists.leaders.load();
    const led = lists.ledBy(me.id);
    return (project: string) => isAdmin || led.includes(project);
  }
  function memberRole(person: Someone, project: string) {
    if (readOnly.isIn(person, project)) return "viewer";
    return person.kind === "human" && lists.leads(person.id, project)
      ? "admin"
      : "member";
  }
  /**
   * 沒加入全部專案的人，只看得到同專案的人和有跨專案角色的（至少找得到管理員、PO）。
   * 負責人另外看得到還沒有任何專案的人，才能把他加進自己的專案
   */
  function seesPerson(me: Someone, person: Someone) {
    if (!isolatedFrom(me) || person.id === me.id || isCross(person))
      return true;
    const theirs = projectsOf(person);
    const mine = projectsOf(me);
    if (theirs.some((project) => mine.includes(project))) return true;
    const isNew = person.kind === "human" && !theirs.length;
    return isNew && lists.ledBy(me.id).length > 0;
  }
  return {
    seesPerson,
    isAdminHere,
    /** 同 adminOf.is，自己讀成員表 */
    isAdmin: async (ctx: Scope, me: Someone) =>
      adminOf.is(await peopleMap(ctx), me),
    requireAdmin,
    requireAdminOrLeader,
    projectAccess,
    requireManageMembers,
    openForLead,
    canManageProject,
    isLead,
    isManager,
    roleManagerOf,
    memberRole,
  };
}
