// 人和權限：成員、專案的快取，誰是管理員、負責人、唯讀，名稱、登入狀態
import { accessCompare } from "../access/access-compare.ts";
import { adminConditions } from "../access/admin-conditions.ts";
import { adminWrites } from "../access/admin-writes.ts";
import type { RequestScope } from "../api.ts";
import { authentication } from "../login/authentication.ts";
import { cardNumbers } from "../cards/card-numbers.ts";
import { changeTracker } from "../change-tracker.ts";
import type { Base } from "./core-base.ts";
import { CROSS, crossRoles } from "../access/cross-roles.ts";
import type { Directory } from "../login/directory.ts";
import { peopleNames } from "../people/people-names.ts";
import { PEOPLE_VERSION, peopleCache } from "../people/people.ts";
import {
  LEADERS,
  permissionLists,
  READ_ONLY,
  ROLES,
} from "../access/permission-lists.ts";
import { personViews } from "../people/person-view.ts";
import { projectManagers, requireHuman } from "../access/project-managers.ts";
import { PROJECTS_VERSION, projectRows } from "../projects/project-rows.ts";
import { projectVisibility } from "../access/project-visibility.ts";
import { readOnlyRules } from "../access/read-only.ts";
import { secrets } from "../login/secrets.ts";
import { sharedChanges } from "../access/shared-changes.ts";
import { RESTORE_GENERATION, RESTORE_ROUND } from "../restore-write-guard.ts";
import { sessions } from "../login/sessions.ts";
import {
  adminOf,
  isPlatformAdmin,
  isWorkspaceAdmin,
  workspaceOf,
} from "../access/workspace-admins.ts";

/** 後面的模組才有的 */
interface Later {
  forgetTeam(): void;
  createFirstProject(): Promise<unknown>;
  checkDirectory: Directory["checkActor"];
}

export function openAccess(base: Base, later: Later) {
  const { tools, settings, transactions, shadow } = base;
  const { orm, db, nowIso, sha256, tokenKey, randomBytes } = tools;

  // ---------- 快取 ----------
  const changes = {
    team: changeTracker(later.forgetTeam),
    access: changeTracker(() => {
      cross.forget();
      lists.forget();
    }),
  };
  const people = peopleCache({
    orm,
    checkEveryMs: settings.peopleCheckMs,
    onForget: later.forgetTeam,
  });
  function invalidatePeople() {
    changes.access.mark();
    people.invalidate();
  }
  /** 卡片、訊息變動只影響團隊狀態，不用讓每台伺服器重讀成員表 */
  function invalidateTeam() {
    changes.team.mark();
    later.forgetTeam();
  }
  function forgetPeople(ctx: RequestScope & { people?: unknown }) {
    invalidatePeople();
    ctx.people = null;
  }
  const projects = projectRows({
    orm,
    checkEveryMs: settings.projectsCheckMs,
    createFirst: later.createFirstProject,
  });
  const { PROJECTS, nameOf } = projects;
  /** 別台伺服器改過的，下一次用到時重讀 */
  const syncCaches = sharedChanges(
    orm,
    {
      [PEOPLE_VERSION]: people.forget,
      [PROJECTS_VERSION]: projects.forget,
      [LEADERS]: () => lists.leaders.forget(),
      [READ_ONLY]: () => lists.readOnly.forget(),
      [ROLES]: () => lists.roles.forget(),
      [CROSS]: () => cross.forget(),
    },
    [RESTORE_ROUND, RESTORE_GENERATION],
  );

  // ---------- 誰在哪些專案、是什麼角色 ----------
  const visibility = projectVisibility(projects);
  const { projectsOf } = visibility;
  const cross = crossRoles({
    orm,
    changes: changes.access,
    nowIso,
    inTransaction: transactions.run,
    invalidatePeople,
  });
  const lists = permissionLists({
    orm,
    changes: changes.access,
    PROJECTS,
    projectsOf,
    adminIds: adminOf.ids,
    invalidatePeople,
  });
  const readOnly = readOnlyRules({
    lists,
    PROJECTS,
    nameOf,
    projectsOf,
    seesAll: visibility.inherits,
    assertVisible(me, id) {
      const project = projects.find(id);
      if (project) visibility.requireDiscoverable(project, me);
    },
  });
  const managers = projectManagers({
    peopleMap: (ctx) => people.read(ctx as RequestScope),
    projects,
    visibility,
    lists,
    readOnly,
    isCross: (person) => cross.has(person),
  });
  const views = personViews({
    PROJECTS,
    projectsOf,
    rolesOf: lists.rolesOf,
  });

  // ---------- 驗證、名稱、管理員的寫入 ----------
  const session = sessions({ orm, sha256, tokenKey, invalidatePeople });
  const login = authentication({
    orm,
    db,
    sessions: session,
    perMinute: settings.requestsPerMinute,
    loginTtlMs: settings.loginTtlMs,
    checkDirectory: later.checkDirectory,
    people,
  });
  /** 不能跟他看得到的專案裡的人同名 */
  const names = peopleNames({
    orm,
    randomBytes,
    PROJECTS,
    nameOf,
    async reachOf(person) {
      await cross.load();
      return cross.has(person) || Number(person.is_admin) === 1
        ? [...PROJECTS]
        : visibility.listOf(person);
    },
  });
  const conditions = adminConditions(orm);
  const writes = adminWrites({ orm, db, nowIso, workspaceOf, conditions });
  const compare =
    shadow &&
    accessCompare({
      orm,
      shadow,
      isEveryTime: base.hasShadowProbe,
      projects,
      lists,
      visibility,
      isReadOnly: readOnly.isIn,
      canManageProject: managers.canManageProject,
    });

  return {
    syncCaches,
    changes,
    people,
    projects,
    numbers: cardNumbers({ orm, projects }),
    visibility,
    cross,
    lists,
    readOnly,
    managers,
    views,
    sessions: session,
    login,
    names,
    conditions,
    writes,
    secrets: secrets({ orm, tokenKey, sha256 }),
    /** 流程用來找「誰是這個角色」。都是快取，重開之後第一次讀也要先載入，不然會把唯讀的人算進去 */
    memberReady: () => Promise.all([lists.readOnly.load(), lists.roles.load()]),
    compareAccess: async (...args: Parameters<NonNullable<typeof compare>>) =>
      compare?.(...args),
    /** 每個模組都可以拿的 */
    tools: {
      requireHuman,
      requireAdmin: managers.requireAdmin,
      isManager: managers.isManager,
      isWorkspaceAdmin,
      isPlatformAdmin,
      adminOf,
      workspaceOf,
      peopleMap: people.read,
      invalidatePeople,
      invalidateTeam,
      forgetPeople,
      PROJECTS,
      nameOf,
      rows: projects.rows,
      projectsOf,
      listOf: visibility.listOf,
      joinedList: visibility.joinedList,
      isolatedFrom: visibility.isolatedFrom,
      assertWritable: readOnly.assertWritable,
      roIn: readOnly.isIn,
      roleNamesIn: lists.roleNamesIn,
      loadLeaders: lists.leaders.load,
      loadReadOnly: lists.readOnly.load,
      loadProjectRoles: lists.roles.load,
      identity: views.identity,
    },
  };
}
export type Access = ReturnType<typeof openAccess>;
