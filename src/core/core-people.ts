// 成員：自己的資料、群組設定、專案成員、帳號和管理員、邀請、加入、介紹
import { accounts } from "../people/accounts.ts";
import { adminRoles } from "../access/admin-roles.ts";
import type { aiGrants } from "../ai/ai-grants.ts";
import { aiToolSettings } from "../ai/ai-tool-settings.ts";
import { auditLog } from "../audit-log.ts";
import type { CloudAi } from "../cloud/cloud-ai.ts";
import type { Access } from "./core-access.ts";
import type { Base } from "./core-base.ts";
import type { Logins } from "./core-logins.ts";
import type { Messages } from "./core-messages.ts";
import type { Projects } from "./core-projects.ts";
import { workspaceCrossKey } from "../access/cross-roles.ts";
import { defaultAdmin } from "../people/default-admin.ts";
import type { flowSettings } from "../flow/settings/flow-settings.ts";
import { DEFAULT_NAME, groupSettings } from "../people/group-settings.ts";
import { memberIntros } from "../people/human-intros.ts";
import { inviteAccept } from "../people/invite-accept.ts";
import { inviteAccess } from "../people/invite-access.ts";
import { inviteRecords } from "../people/invite-records.ts";
import { invitations } from "../people/invites.ts";
import { joinRequests } from "../people/join.ts";
import { loginReset } from "../login/login-reset.ts";
import { loginRoutes } from "../login/logins.ts";
import { memberMatrix } from "../people/member-matrix.ts";
import { membership } from "../people/membership.ts";
import { myProfile } from "../people/my-profile.ts";
import { newPeople } from "../people/new-people.ts";
import { pageHtml } from "../page-html.ts";
import {
  readAvatarText,
  readPersonName,
  readRole,
} from "../people/people-names.ts";
import { isOnline } from "../people/people.ts";
import { profileDetails } from "../people/profile-details.ts";
import { projectMembers } from "../people/project-members.ts";
import type { themeAi } from "../themes/theme-ai.ts";
import { workspaceLeave } from "../people/workspace-leave.ts";
import { workspaceNames } from "../people/workspace-names.ts";

/** 後面的模組才有的 */
interface Later {
  themeMeta: ReturnType<typeof themeAi>["themeMeta"];
  readGrants: ReturnType<typeof aiGrants>["read"];
  readWorkflows: ReturnType<typeof flowSettings>["forProjects"];
  checkCloudAi: CloudAi["checkProjects"];
}

export function corePeople(
  base: Base,
  access: Access,
  logins: Logins,
  messages: Messages,
  projects: Projects,
  later: Later,
) {
  const { settings, transactions, live } = base;
  const { lists, cross, managers, names, numbers, views, visibility } = access;
  const { conditions, writes } = access;
  const { devices, creds, limits, directory, requireReauth } = logins;
  const shared = { ...base.tools, ...access.tools, conditions, writes };
  const { orm, PROJECTS, workspaceOf, projectsOf } = shared;
  const { assertFree: assertNameFree, newCode } = names;
  const { createMessage: send } = messages;
  const { respond, only } = projects.settings;
  const reloadProjects = () => access.projects.load(true);
  const inTransaction = transactions.run;
  const { memberRole } = managers;
  const memberTitle = lists.titleOf;

  // ---------- 自己的資料、群組設定 ----------
  const profile = myProfile({
    ...shared,
    inTransaction,
    readAvatarText,
    validateName: readPersonName,
    async assertNameFree(me, name) {
      await cross.load();
      const isEverywhere = cross.has(me) || Number(me.is_admin) === 1;
      await assertNameFree(name, {
        exceptId: me.id,
        projects: isEverywhere ? [...PROJECTS] : projectsOf(me),
      });
    },
    themeMeta: later.themeMeta,
    detailsOf: profileDetails({
      ...shared,
      async ready() {
        await lists.roles.load();
        await access.projects.load();
        await lists.readOnly.load();
      },
      projectsReadOnlyFor: access.readOnly.projectsReadOnlyFor,
      rolesOf: lists.rolesOf,
      hoursFor: messages.ttl.hoursFor,
      boardLimit: settings.boardLimit,
      readGrants: later.readGrants,
      readRepositories: projects.repositories.readFor,
      readWorkflows: later.readWorkflows,
    }),
  });
  const page = pageHtml({
    defaultName: DEFAULT_NAME,
    readName: () => group.nameOf(),
  });
  const group: ReturnType<typeof groupSettings> = groupSettings({
    ...shared,
    defaults: { openJoin: settings.openJoin, roomCode: settings.roomCode },
    live,
    onRename: page.forgetName, // 網頁上的群組名立刻換新
  });
  const aiTools = aiToolSettings({ ...shared, record: group.record });

  // ---------- 專案成員 ----------
  const memberDeps = {
    ...shared,
    requireManage: managers.requireManageMembers,
    loadProjects: reloadProjects,
    isHidden: visibility.isHidden,
    isCross: cross.has,
    crossKey: workspaceCrossKey,
    openProjects: visibility.openProjects,
    readRole,
    keyOf: numbers.shownOf,
    respond,
    access: {
      cross: () => cross.load(true),
      leaders: () => lists.leaders.load(true),
      readOnly: () => lists.readOnly.load(true),
      personRoles: () => lists.roles.load(true),
      savePersonRoles: lists.saveRoles,
    },
  };
  const members = membership({
    ...memberDeps,
    loadCross: () => cross.load(),
    readProjects: visibility.readProjects,
    checkCloudAi: later.checkCloudAi,
    readPersonRoles: memberDeps.access.personRoles,
    savePersonRoles: lists.saveRoles,
  });
  const matrix = memberMatrix({
    ...memberDeps,
    membership: members,
    send,
    respondTo: async (ctx, me, extra) => only(await respond(ctx, extra), me),
  });
  const inProject = projectMembers({
    ...memberDeps,
    requireAccess: managers.projectAccess,
    canManage: managers.canManageProject,
    memberRole,
    memberTitle,
    projectRolesOf: lists.rolesOf,
    membership: members,
    matrix,
    async isInWorkspace(me, person) {
      const workspace = workspaceOf(me);
      return workspace === "default"
        ? workspaceOf(person) === "default"
        : projects.workspaces.isMember(workspace, person);
    },
  });

  // ---------- 帳號、管理員、離開工作區 ----------
  const accountDeps = {
    ...shared,
    requireReauth,
    notifyRequests: messages.pushed.creationRequests,
  };
  const reset = loginReset(shared);
  const account = accounts({
    ...accountDeps,
    canDiscover: visibility.canDiscover,
    isIsolated: visibility.isolatedFrom,
    seesPerson: managers.seesPerson,
    memberRole,
    memberTitle,
    isOnline,
    loadAccess: (fresh) =>
      fresh
        ? Promise.all([
            access.projects.load("fresh"),
            lists.leaders.load(true),
            lists.readOnly.load(true),
            lists.roles.load(),
          ])
        : Promise.all([cross.load(), lists.leaders.load(), lists.roles.load()]),
    publicView: views.publicView,
    forProject: views.forProject,
    resettableIds: reset.idsFor,
    assertNameFree: ({ id, name }) => assertNameFree(name, { exceptId: id }),
    deadToken: () => shared.tokenKey(shared.newToken()),
    dropPerson: (id) => live?.dropPerson(id),
  });
  const admins = adminRoles(accountDeps);
  const leaving = workspaceLeave({
    ...accountDeps,
    crossKey: workspaceCrossKey,
    dropPerson: (id, workspace) => live?.dropPerson(id, workspace),
  });

  // ---------- 邀請、登入、自己註冊 ----------
  const records = inviteRecords(shared);
  const admissionNames = workspaceNames(orm);
  const invites = invitations({
    ...shared,
    readName: readPersonName,
    readRole,
    records,
    assertNameFree,
    names: admissionNames,
    reset,
    findInDirectory: directory.inviteRecipient,
  });
  const accept = inviteAccept({
    ...shared,
    invites,
    records,
    reset,
    names: admissionNames,
    access: inviteAccess({ orm, lists, PROJECTS }),
    sessions: access.sessions,
    logins: logins.logins,
    limits,
    creds,
    devices,
    directory: () => directory,
    withWorkspaceWrite: base.workspaces.withWorkspaceWrite,
    groupName: group.nameOf,
    readName: readPersonName,
    assertNameFree,
    newCode,
    send,
  });
  const login = loginRoutes({
    ...shared,
    publicView: views.publicView,
    readRestorer: logins.readRestorer,
    limits,
    logins: logins.logins,
    pairs: logins.pairs,
    accept,
    directory: () => directory,
    creds,
    devices,
    notices: logins.notices,
  });
  const newcomers = newPeople({
    ...shared,
    tokenTtlMs: settings.loginTtlMs,
    inTransaction,
    joinRules: group.joinRules,
    signupsPerHour: settings.signupsPerHour,
    captcha: logins.captcha,
    names,
    creds,
    publicView: views.publicView,
  });
  const joins = joinRequests({
    ...shared,
    requireDiscoverable: visibility.requireDiscoverable,
    workspaceAdmin: shared.isWorkspaceAdmin,
    platformAdmin: shared.isPlatformAdmin,
    projectRows: access.projects.rows,
    loadProjects: access.projects.load,
    saveProjectRoles: lists.saveRoles,
    readRole,
    applyMembership: members.change,
    liveTo: (ids, type, data) => live?.toPeople(ids, type, data),
  });
  return {
    profile,
    page,
    group,
    aiTools,
    members,
    inProject,
    accounts: account,
    admins,
    leaving,
    invites,
    login,
    newcomers,
    joins,
    intros: memberIntros({ ...shared, readRole }),
    audit: auditLog(shared),
    /** 每個請求先確定有預設管理員；這個站不用就是 null */
    prepareAdmin: settings.hasDefaultAdmin
      ? defaultAdmin(() => newcomers.ensureAdmin(settings.adminPassword))
      : null,
  };
}
export type PeopleParts = ReturnType<typeof corePeople>;
