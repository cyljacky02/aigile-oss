// 專案：名稱和代號、設定、程式庫、看板、角色、建立到永久刪除；以及工作區
import { adminNotices } from "../access/admin-notices.ts";
import type { Access } from "./core-access.ts";
import type { Base } from "./core-base.ts";
import type { Logins } from "./core-logins.ts";
import type { Messages } from "./core-messages.ts";
import { customRoles } from "../access/custom-roles.ts";
import { firstProject } from "../projects/first-project.ts";
import type { joinRequests } from "../people/join.ts";
import { projectBoard } from "../cards/project-board.ts";
import { projectLifecycle } from "../projects/project-lifecycle.ts";
import { projectNames } from "../projects/project-names.ts";
import { projectPurge } from "../projects/project-purge.ts";
import { projectRepositories } from "../projects/project-repositories.ts";
import { projectRequests } from "../projects/project-requests.ts";
import { projectSettings } from "../projects/project-settings.ts";
import { projectTemplates } from "../projects/project-templates.ts";
import type { Statement } from "../api.ts";
import { recoveryPolicy } from "../access/recovery-policy.ts";
import { adminsOf } from "../access/workspace-admins.ts";
import { workspaceList } from "../projects/workspaces.ts";

/** 後面的模組才有的 */
interface Later {
  readJoinSettings: ReturnType<typeof joinRequests>["joinSettings"];
}

export function coreProjects(
  base: Base,
  access: Access,
  { requireReauth }: Logins,
  messages: Messages,
  later: Later,
) {
  const { transactions, vault, workspaces, docStorage } = base;
  const { projects, visibility, lists, cross, managers, writes } = access;
  const { conditions } = access;
  const shared = { ...base.tools, ...access.tools, writes, requireReauth };
  const { isPlatformAdmin, isWorkspaceAdmin } = shared;
  const { invalidate: invalidateProjects } = projects;
  const { canDiscover, requireDiscoverable } = visibility;
  const reloadProjects = () => projects.load(true);
  const saveAll = (workspace: string, changes: Statement[]) =>
    workspaces.withClaimWrite(() => writes.together(workspace, changes));

  // ---------- 名稱、程式庫、設定。回應都是專案頁的完整內容 ----------
  const names = projectNames({
    ...shared,
    loadProjects: reloadProjects,
    invalidateProjects,
    codes: projects.codes,
    mustFixCodes: workspaces.mustFixCodes,
    saveAll,
    respond: (ctx) => settings.respond(ctx),
  });
  const repositories = projectRepositories({
    ...shared,
    openForLead: managers.openForLead,
    record: (...args) => settings.record(...args),
    encrypt: vault.encrypt,
    decrypt: vault.decrypt,
    respond: (ctx) => settings.respond(ctx),
  });
  const settings: ReturnType<typeof projectSettings> = projectSettings({
    ...shared,
    requireAdminOrLeader: managers.requireAdminOrLeader,
    openToManage: (ctx, me, id) => managers.projectAccess(ctx, me, id, true),
    openForLead: managers.openForLead,
    canManage: managers.canManageProject,
    canDiscover,
    loadProjects: projects.load,
    invalidateProjects,
    codeOf: (id) => projects.codes().current[id],
    seesAll: visibility.inherits,
    async loadAccess() {
      const [, leaders, readOnly] = await Promise.all([
        cross.load(),
        lists.leaders.load(),
        lists.readOnly.load(),
      ]);
      return { leaders, readOnly };
    },
    adminsOf,
    crossRoleIds: cross.idsAmong,
    readRoles: () => roles.readAll(),
    loadPersonRoles: lists.roles.load,
    readJoinSettings: later.readJoinSettings,
    names,
    repositories,
  });
  const roles = customRoles({
    ...shared,
    managerOf: managers.roleManagerOf,
    async countInUse(ctx, project, key) {
      const shown = await settings.views(ctx);
      const found = shown.find(({ id }) => id === project);
      return found?.roles.find((role) => role.key === key)?.inUse ?? 0;
    },
    readPersonRoles: () => lists.roles.load(true),
    savePersonRoles: lists.saveRoles,
    projectsFor: async (ctx, me) =>
      settings.only(await settings.respond(ctx), me),
  });
  const board = projectBoard({
    ...shared,
    projectAccess: managers.projectAccess,
    canManageProject: managers.canManageProject,
  });

  // ---------- 建立、封存、刪除 ----------
  const policy = recoveryPolicy(shared);
  const noticesFor = adminNotices({
    ...shared,
    canDiscover: (project, person, workspace) =>
      canDiscover(project, { ...person, selectedWorkspaceId: workspace }),
  });
  const purge = projectPurge({
    ...shared,
    docStorage,
    withWorkspaceWrite: workspaces.withWorkspaceWrite,
    invalidateProjects,
  });
  const lifecycle = projectLifecycle({
    ...shared,
    requireCreate: (...args) => requests.requireCreate(...args),
    requireAdminOrLeader: managers.requireAdminOrLeader,
    requireDiscoverable,
    canDiscover,
    loadProjects: reloadProjects,
    invalidateProjects,
    crossMembers: cross.membersIn,
    readLeaders: () => lists.leaders.load(true),
    forgetLeaders: lists.leaders.forget,
    names,
    saveAll,
    policy,
    noticesFor,
    purgeNow: purge.purgeNow,
    removeFiles: (workspace, id) =>
      messages.files.cleanPurged(workspace, "project", id),
    respond: settings.respond,
  });
  const workspace = workspaceList({
    ...shared,
    hasOthers: workspaces.hasOthers,
    canCreate: async (me) =>
      isPlatformAdmin(me) && (await workspaces.isSecondaryReady()),
  });
  const requests: ReturnType<typeof projectRequests> = projectRequests({
    ...shared,
    conditions,
    readCode: names.readCode,
    createProject: lifecycle.create,
    inWorkspace: workspace.select,
    notify: messages.pushed.creationRequests,
  });
  return {
    policy,
    names,
    repositories,
    settings,
    roles,
    board,
    noticesFor,
    purge,
    lifecycle,
    workspaces: workspace,
    requests,
    templates: projectTemplates({
      ...shared,
      canManage: (me) => isWorkspaceAdmin(me) || isPlatformAdmin(me),
    }),
    /** 新站第一次有人來時 */
    createFirst: firstProject({
      ...shared,
      names,
      withClaimWrite: workspaces.withClaimWrite,
      inTransaction: transactions.run,
      mustClaim: workspaces.isActive,
    }),
  };
}
export type Projects = ReturnType<typeof coreProjects>;
