// 「成員與權限」：一次存很多人的專案、跨專案角色、負責人、專案角色、唯讀。
// 先把每一種改變都檢查完，才開始存。專案負責人也能用，但只能動自己負責的專案
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  ApiError,
  invalid,
  type ByProject,
  type People,
  type Person,
  type RequestScope,
  type Statement,
} from "../api.ts";
import { HOME, type AdminConditions } from "../access/admin-conditions.ts";
import type { AdminWrites } from "../access/admin-writes.ts";
import { saveSetting } from "../app-settings.ts";
import { UNFINISHED, type Card } from "../cards/card-view.ts";
import { anyOf, asStatement, type Orm } from "../db/client.ts";
import {
  app_settings,
  cards,
  participants,
  project_events,
  workspace_members,
} from "../db/schema.ts";
import {
  isMember,
  returnCard,
  type CrossRoles,
  type Impact,
  type Membership,
  type MembershipChange,
} from "./membership.ts";
import type { SendMessage } from "../messages/message-send.ts";

/** 一位成員要改的；沒帶的不動 */
export interface MemberChange {
  id: string;
  projects?: string[];
  crossRole?: boolean;
  /** 要當負責人的專案，沒列到的就取消 */
  leaderOf?: string[];
  readOnlyIn?: string[];
  projectRoles?: Record<string, unknown>;
  allowEmpty?: boolean;
  /** 只改一個專案時：在不在、是不是唯讀 */
  included?: boolean;
  readOnly?: boolean;
}
interface Body {
  changes?: unknown;
  /** 只改這個專案；其他專案維持不變 */
  project?: unknown;
  dryRun?: unknown;
}
type ByPerson = Record<string, ByProject<string> | undefined>;
type Lists = Record<string, string[]>;
interface OfPerson {
  participantId: string;
  name: string;
}
interface LeaderChange extends OfPerson {
  project: string;
  leader: boolean;
  /** 移出專案時自動取消的 */
  auto?: true;
}
interface RoleChange extends OfPerson {
  project: string;
  role: string;
}
interface ReadOnlyChange extends OfPerson {
  project: string;
  readOnly: boolean;
  returned: Card[];
}
interface Deps {
  orm: Orm;
  db: { batch(statements: Statement[]): Promise<unknown> };
  nowIso(): string;
  requireAdmin(ctx: RequestScope, me: Person, what: string): Promise<void>;
  /** 能管理這個專案，而且沒封存；不行就丟錯 */
  requireManage(
    ctx: RequestScope,
    me: Person,
    project: string,
  ): Promise<unknown>;
  isWorkspaceAdmin(person: Person | undefined): boolean;
  isPlatformAdmin(person: Person | undefined): boolean;
  adminOf: {
    (people: People): Person | null;
    is(people: People, person: Person): boolean;
  };
  workspaceOf(person: Person): string;
  peopleMap(ctx: RequestScope): Promise<People>;
  forgetPeople(ctx: RequestScope): void;
  loadProjects(): Promise<unknown>;
  PROJECTS: string[];
  nameOf(project: string): string;
  listOf(person: Pick<Person, "id" | "projects">): string[];
  isHidden(me: Person, project: string): boolean;
  /** 跨專案角色會自動加入的專案：沒封存、不是私人的 */
  openProjects(workspace: string): string[];
  /** 每次都重讀 */
  access: {
    cross(): Promise<CrossRoles>;
    leaders(): Promise<ByProject<string[]>>;
    readOnly(): Promise<ByProject<string[]>>;
    personRoles(): Promise<ByPerson>;
    savePersonRoles(roles: ByPerson): Promise<unknown>;
  };
  isCross(person: Person, cross: CrossRoles): boolean;
  crossKey(workspace: string, id: string): string;
  readRole(value: unknown): string;
  keyOf(card: Card): string;
  membership: Membership;
  conditions: AdminConditions;
  writes: Pick<AdminWrites, "assertEvent" | "event" | "together">;
  send: SendMessage;
  /** 專案頁的內容；extra 一起回 */
  respond(ctx: RequestScope, extra?: object): Promise<object>;
  /** 同上，只留這個人看得到的專案 */
  respondTo(ctx: RequestScope, me: Person, extra: object): Promise<object>;
}

const nextVersion = sql`${participants.version} + 1`;
const forbid = (message: string) =>
  new ApiError(403, "NOT_PROJECT_LEADER", message);
const missingProject = () => new ApiError(404, "NOT_FOUND", "找不到這個專案");
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function memberMatrix({
  orm,
  db,
  nowIso,
  requireAdmin,
  requireManage,
  isWorkspaceAdmin,
  isPlatformAdmin,
  adminOf,
  workspaceOf,
  peopleMap,
  forgetPeople,
  loadProjects,
  PROJECTS,
  nameOf,
  listOf,
  isHidden,
  openProjects,
  access,
  isCross,
  crossKey,
  readRole,
  keyOf,
  membership,
  conditions,
  writes,
  send,
  respond,
  respondTo,
}: Deps) {
  const { activeOf } = membership;
  const byProject = (valueOf: (project: string) => string[]): Lists =>
    Object.fromEntries(PROJECTS.map((id) => [id, valueOf(id)]));

  /** 這次修改：誰改的、改之前的樣子，和檢查到一半的結果 */
  async function start(ctx: RequestScope, me: Person) {
    await loadProjects();
    const saved = await access.cross();
    const leaders = await access.leaders();
    const people = await peopleMap(ctx);
    const caller = people.get(me.id);
    const isAdmin =
      isWorkspaceAdmin(caller) ||
      isPlatformAdmin(caller) ||
      adminOf.is(people, me);
    const mine = PROJECTS.filter((id) => leaders[id]?.includes(me.id));
    const admin = adminOf(people);
    if (!isAdmin && !mine.length)
      throw new ApiError(
        403,
        "NOT_ADMIN",
        `只有群組管理員（${admin?.name || "未設定"}）或專案 leader 能管理成員。`,
      );
    return {
      me,
      people,
      admin,
      isAdmin,
      /** 他負責的專案 */
      mine,
      cross: {
        add: new Set(saved.add),
        remove: new Set(saved.remove),
        frozen: saved.frozen,
      },
      leaders: byProject((id) => [...(leaders[id] ?? [])]),
      memberships: [] as (MembershipChange & { projects: string[] })[],
    };
  }
  type Edit = Awaited<ReturnType<typeof start>>;
  function personIn({ people }: Edit, id: unknown) {
    const person = people.get(String(id));
    if (!isMember(person))
      throw new ApiError(404, "NOT_FOUND", `找不到成員 ${id}`);
    return person;
  }
  /** 改完之後在哪些專案 */
  const projectsAfter = (edit: Edit, person: Person) =>
    edit.memberships.find(({ id }) => id === person.id)?.projects ??
    activeOf(person);
  const reachAfter = (edit: Edit, person: Person) =>
    isCross(person, edit.cross) ? [...PROJECTS] : projectsAfter(edit, person);

  /** 只改一個專案的寫法，換成一般的：其他專案照目前的 */
  async function expand(
    ctx: RequestScope,
    edit: Edit,
    project: unknown,
    changes: MemberChange[],
  ) {
    if (typeof project !== "string" || !project)
      throw invalid("project 需為專案 ID");
    await requireManage(ctx, edit.me, project);
    if (!edit.isAdmin && !edit.mine.includes(project))
      throw forbid("只能更改自己負責的專案成員。");
    const readOnly = await access.readOnly();
    const pick = (isOn: boolean, isOnNow: (id: string) => boolean) =>
      PROJECTS.filter((id) => (id === project ? isOn : isOnNow(id)));
    return changes.map((change): MemberChange => {
      const person = personIn(edit, change?.id);
      const { included, readOnly: isReadOnly } = change;
      const current = listOf(person);
      return {
        id: person.id,
        ...(typeof included === "boolean"
          ? { projects: pick(included, (id) => current.includes(id)) }
          : {}),
        ...(typeof isReadOnly === "boolean"
          ? {
              readOnlyIn: pick(
                isReadOnly,
                (id) => !!readOnly[id]?.includes(person.id),
              ),
            }
          : {}),
      };
    });
  }

  // ---------- 檢查：每一種各自一段，順序就是錯誤出現的順序 ----------
  function planCross(edit: Edit, changes: MemberChange[]) {
    const { me, cross, isAdmin } = edit;
    const planned: (OfPerson & { crossRole: boolean })[] = [];
    for (const { id, crossRole } of changes) {
      if (typeof crossRole !== "boolean") continue;
      const person = personIn(edit, id);
      if (workspaceOf(person) !== HOME || person.workspace_removed_at)
        throw new ApiError(404, "NOT_FOUND", "找不到啟用中的工作區成員");
      if (isCross(person, cross) === crossRole) continue;
      if (!isAdmin) throw forbid("只有管理員能設定跨專案角色。");
      if (!crossRole && person.id === me.id)
        throw new ApiError(
          400,
          "ADMIN_CROSS_ROLE",
          "管理員本人不能關掉自己的跨專案角色（避免沒人能管專案）。",
        );
      if (crossRole) {
        cross.remove.delete(person.id);
        cross.add.add(person.id);
      } else cross.add.delete(person.id);
      planned.push({ participantId: person.id, name: person.name, crossRole });
    }
    return planned;
  }
  /** 負責人只能動自己負責的專案，不能動管理員，也不能把自己移出去 */
  function assertLeaderMay(edit: Edit, person: Person, next: string[]) {
    const { me, people, mine } = edit;
    const current = activeOf(person);
    const removed = current.filter((id) => !next.includes(id));
    const touched = [...next.filter((id) => !current.includes(id)), ...removed];
    const outside = touched.filter((id) => !mine.includes(id));
    if (outside.some((id) => isHidden(me, id))) throw missingProject();
    if (outside.length)
      throw forbid(
        `你不是「${outside.map(nameOf).join("、")}」的專案負責人，不能改那些專案的成員。`,
      );
    if (adminOf.is(people, person)) throw forbid("專案負責人不能改管理員。");
    if (person.id === me.id && removed.length)
      throw forbid("專案負責人不能把自己移出專案。");
  }
  function planMemberships(
    edit: Edit,
    changes: MemberChange[],
    managed: string | null,
  ) {
    for (const change of changes) {
      const { crossRole, allowEmpty } = change;
      if (change.projects === undefined && crossRole !== true) continue;
      const person = personIn(edit, change.id);
      const current = activeOf(person);
      // 操作的人的名單裡沒有他看不到的專案；補回去，才不會被當成移出
      const given = Array.isArray(change.projects)
        ? [
            ...change.projects,
            ...current.filter(
              (id) => !change.projects?.includes(id) && isHidden(edit.me, id),
            ),
          ]
        : change.projects;
      const { id, name } = person;
      if (isCross(person, edit.cross)) {
        const isList = Array.isArray(given);
        if (
          !edit.isAdmin &&
          isList &&
          PROJECTS.some((project) => !given.includes(project))
        )
          throw forbid(`${name} 是跨專案角色，專案負責人不能改。`);
        const all = [...new Set([...current, ...openProjects(HOME)])];
        edit.memberships.push({
          id,
          projects: crossRole === true || !isList ? all : given,
          allowEmpty: true,
          keepExisting: crossRole === true,
        });
        continue;
      }
      const isLeaving = !!managed && allowEmpty === true;
      if (
        Array.isArray(given) &&
        !given.length &&
        person.kind !== "human" &&
        !isLeaving
      )
        throw new ApiError(
          400,
          "NEEDS_ONE_PROJECT",
          `${name} 至少要屬於一個專案。`,
        );
      const next = given ?? current;
      if (!edit.isAdmin) assertLeaderMay(edit, person, next);
      edit.memberships.push({
        id,
        projects: next,
        allowEmpty: true,
        allowEmptyAi: isLeaving,
      });
    }
  }
  function planLeaders(
    edit: Edit,
    changes: MemberChange[],
    managed: string | null,
  ) {
    const { leaders } = edit;
    const planned: LeaderChange[] = [];
    for (const { id, leaderOf } of changes) {
      if (!Array.isArray(leaderOf)) continue;
      const person = personIn(edit, id);
      const wanted = leaderOf.map(String);
      if (person.kind !== "human" && wanted.length)
        throw invalid("專案負責人只能是人類");
      for (const project of PROJECTS) {
        const isOn = wanted.includes(project);
        if (leaders[project].includes(person.id) === isOn) continue;
        if (isHidden(edit.me, project)) {
          if (isOn) throw missingProject();
          continue;
        }
        if (!edit.isAdmin && managed !== project)
          throw forbid("只有管理員能指定專案負責人。");
        if (isOn && !reachAfter(edit, person).includes(project))
          throw new ApiError(
            400,
            "LEADER_NOT_MEMBER",
            `${person.name} 要先加入「${nameOf(project)}」才能當專案負責人。`,
          );
        toggle(leaders, project, person.id, isOn);
        planned.push({
          participantId: person.id,
          name: person.name,
          project,
          leader: isOn,
        });
      }
    }
    // 移出專案就不再是負責人
    for (const { id, projects } of edit.memberships)
      for (const project of PROJECTS) {
        if (projects.includes(project) || !leaders[project].includes(id))
          continue;
        toggle(leaders, project, id, false);
        planned.push({
          participantId: id,
          name: personIn(edit, id).name,
          project,
          leader: false,
          auto: true,
        });
      }
    return planned;
  }
  function toggle(lists: Lists, project: string, id: string, isOn: boolean) {
    const others = lists[project].filter((item) => item !== id);
    lists[project] = isOn ? [...others, id] : others;
  }
  async function planRoles(edit: Edit, changes: MemberChange[]) {
    const current = await access.personRoles();
    const planned: RoleChange[] = [];
    for (const { id, projectRoles } of changes) {
      if (!isObject(projectRoles)) continue;
      const person = personIn(edit, id);
      const { name } = person;
      if (person.kind !== "human")
        throw invalid("AI 的角色在「我的 AI」改，不分專案");
      const after = reachAfter(edit, person);
      for (const [project, value] of Object.entries(projectRoles)) {
        if (isHidden(edit.me, project)) throw missingProject();
        if (!after.includes(project))
          throw invalid(
            `${name} 不在「${nameOf(project)}」，不能設那個專案的角色`,
          );
        if (!edit.isAdmin && !edit.mine.includes(project))
          throw forbid(
            `你不是「${nameOf(project)}」的專案負責人，不能改那個專案的角色。`,
          );
        const role = readRole(value);
        if ((current[person.id]?.[project] || "") !== role)
          planned.push({ participantId: person.id, name, project, role });
      }
    }
    return planned;
  }
  /** 唯讀的人和他的 AI，在那個專案沒做完的卡 */
  const readCardsOf = (edit: Edit, person: Person, project: string) => {
    const ais = [...edit.people.values()].filter(
      ({ kind, owner_id }) => kind === "ai" && owner_id === person.id,
    );
    return orm
      .select()
      .from(cards)
      .where(
        and(
          eq(cards.project, project),
          inArray(cards.status, UNFINISHED),
          anyOf(cards.owner_id, [person.id, ...ais.map(({ id }) => id)]),
        ),
      )
      .orderBy(asc(cards.seq));
  };
  async function planReadOnly(edit: Edit, changes: MemberChange[]) {
    const saved = await access.readOnly();
    const before = byProject((id) => saved[id] ?? []);
    const next = byProject((id) => [...before[id]]);
    const planned: ReadOnlyChange[] = [];
    for (const { id, readOnlyIn } of changes) {
      if (!Array.isArray(readOnlyIn)) continue;
      const person = personIn(edit, id);
      const { name } = person;
      if (person.kind !== "human")
        throw invalid("唯讀只能設人類；他名下的 AI 會跟著唯讀");
      const wanted = readOnlyIn.map(String);
      const after = reachAfter(edit, person);
      for (const project of PROJECTS) {
        const isOn = wanted.includes(project);
        if (next[project].includes(person.id) === isOn) continue;
        if (isHidden(edit.me, project)) {
          if (isOn) throw missingProject();
          continue;
        }
        if (!edit.isAdmin && !edit.mine.includes(project))
          throw forbid(
            `你不是「${nameOf(project)}」的專案負責人，不能改那個專案的權限。`,
          );
        if (isOn) assertMayBeReadOnly(edit, person, project, after);
        toggle(next, project, person.id, isOn);
        planned.push({
          participantId: person.id,
          name,
          project,
          readOnly: isOn,
          returned: isOn ? await readCardsOf(edit, person, project) : [],
        });
      }
    }
    for (const project of PROJECTS)
      if (edit.leaders[project].some((id) => next[project].includes(id)))
        throw invalid(`唯讀的人不能當專案負責人（${nameOf(project)}）`);
    // 移出專案就不用記唯讀
    for (const { id, projects } of edit.memberships)
      for (const project of PROJECTS)
        if (!projects.includes(project)) toggle(next, project, id, false);
    const isChanged = JSON.stringify(next) !== JSON.stringify(before);
    return { planned, next: isChanged || planned.length ? next : null };
  }
  function assertMayBeReadOnly(
    { people, leaders }: Edit,
    person: Person,
    project: string,
    after: string[],
  ) {
    const { name } = person;
    if (!after.includes(project))
      throw invalid(`${name} 不在「${nameOf(project)}」，不能設唯讀`);
    if (
      isWorkspaceAdmin(person) ||
      isPlatformAdmin(person) ||
      adminOf.is(people, person)
    )
      throw invalid("管理員不能設成唯讀");
    if (leaders[project].includes(person.id))
      throw invalid(
        `${name} 是「${nameOf(project)}」的專案負責人，先取消專案負責人再設唯讀`,
      );
  }
  /** 跨專案角色在每個專案都看得到，所以哪裡都不能同名 */
  function assertCrossNamesFree(
    edit: Edit,
    planned: ReturnType<typeof planCross>,
  ) {
    for (const { participantId, name, crossRole } of planned) {
      if (!crossRole) continue;
      const same = [...edit.people.values()].filter(
        (other) =>
          other.id !== participantId &&
          isMember(other) &&
          other.name.toLowerCase() === name.toLowerCase(),
      );
      for (const other of same) {
        const theirs =
          edit.memberships.find(({ id }) => id === other.id)?.projects ??
          membership.reachOf(other, edit.cross);
        if (theirs.length)
          throw new ApiError(
            409,
            "NAME_TAKEN",
            `名稱「${name}」在「${theirs.map(nameOf).join("、")}」已被使用，請先請其中一位改名再設跨專案`,
          );
      }
    }
  }

  // ---------- 存 ----------
  const record = (project: string, me: Person, at: string, text: string) =>
    asStatement(
      orm
        .insert(project_events)
        .values({ project_id: project, at, actor_id: me.id, text }),
    );
  const save = (key: string, value: unknown) =>
    asStatement(saveSetting(orm, key, JSON.stringify(value)));
  async function saveReadOnly(
    ctx: RequestScope,
    me: Person,
    { planned, next }: Awaited<ReturnType<typeof planReadOnly>>,
  ) {
    if (!next) return;
    const at = nowIso();
    await db.batch([
      save("read_only", next),
      ...planned.flatMap(({ name, project, readOnly, returned }) => [
        record(
          project,
          me,
          at,
          `${me.name} 把 ${name} 設為${readOnly ? "唯讀" : "一般成員"}${returned.length ? `（${returned.length} 張卡退回待處理）` : ""}`,
        ),
        ...returned.flatMap((card) =>
          returnCard(
            orm,
            card,
            me,
            at,
            `${name} 在「${nameOf(project)}」改為唯讀，改為未指派（狀態改為待處理）`,
          ),
        ),
      ]),
    ]);
    await access.readOnly();
    forgetPeople(ctx);
  }
  async function saveRoles(me: Person, planned: RoleChange[]) {
    if (!planned.length) return;
    const roles = { ...(await access.personRoles()) }; // 重讀：移出專案時可能清掉了一些
    for (const { participantId: id, project, role } of planned) {
      const next = { ...roles[id] };
      if (role) next[project] = role;
      else delete next[project];
      roles[id] = next;
    }
    await access.savePersonRoles(roles);
    const at = nowIso();
    await db.batch(
      planned.map(({ name, project, role }) =>
        record(
          project,
          me,
          at,
          `${me.name} 把 ${name} 的角色設為「${role || "未設定"}」`,
        ),
      ),
    );
  }
  async function saveCrossAndLeaders(
    { me, cross, leaders }: Edit,
    crossChanges: ReturnType<typeof planCross>,
    leaderChanges: LeaderChange[],
  ) {
    const at = nowIso();
    const changes: Statement[] = [];
    if (crossChanges.length)
      changes.push(
        save("cross_roles", {
          add: [...cross.add],
          remove: [...cross.remove],
          frozen: cross.frozen || at, // 要留著，不然會重新套用舊規則
        }),
        ...crossChanges.flatMap(({ name, crossRole }) =>
          openProjects(HOME).map((project) =>
            record(
              project,
              me,
              at,
              `${me.name} ${crossRole ? "設" : "取消"} ${name} 為跨專案角色`,
            ),
          ),
        ),
      );
    if (leaderChanges.length)
      changes.push(
        save("project_leaders", leaders),
        ...leaderChanges.map(({ name, project, leader, auto }) =>
          record(
            project,
            me,
            at,
            auto
              ? `${name} 已移出，不再是專案負責人`
              : `${me.name} ${leader ? "指定" : "取消"} ${name} 為專案負責人`,
          ),
        ),
      );
    if (changes.length) await db.batch(changes);
    await access.cross();
    await access.leaders();
  }
  /** 負責人改了成員，跟管理員說一聲；發不出去不影響修改 */
  async function tellAdmin(ctx: RequestScope, edit: Edit, impact: Impact[]) {
    const { me, admin, mine } = edit;
    if (edit.isAdmin || !admin) return;
    const at = nowIso();
    for (const project of mine) {
      const where = nameOf(project);
      const lines = impact.flatMap(
        ({ name, added, removed, returnedCards }) => {
          const count = returnedCards.length;
          const cardsText = count ? `（${count} 張卡退回待處理）` : "";
          return [
            ...(added.includes(project) ? [`把 ${name} 加入${where}`] : []),
            ...(removed.includes(project)
              ? [`把 ${name} 移出${where}${cardsText}`]
              : []),
          ];
        },
      );
      if (!lines.length) continue;
      await send(ctx, me, {
        text: `[通知] 【${where}】${me.name}（${where} leader）${lines.join("；")}`.slice(
          0,
          1900,
        ),
        requestId: `leader_${me.id}_${project}_${at}`.slice(0, 128),
        recipientIds: [admin.id],
        project,
      }).catch(() => {});
    }
  }

  /** managed：從某個專案的成員頁改的，那個專案的負責人就能指定負責人 */
  async function change(
    ctx: RequestScope,
    me: Person,
    body: Body,
    managed: string | null = null,
  ) {
    const edit = await start(ctx, me);
    if (!Array.isArray(body.changes) || !body.changes.every(isObject))
      throw invalid("changes 需為陣列");
    const given = body.changes as unknown[] as MemberChange[];
    const changes =
      body.project === undefined
        ? given
        : await expand(ctx, edit, body.project, given);
    const dryRun = body.dryRun === true;

    const crossChanges = planCross(edit, changes);
    planMemberships(edit, changes, managed);
    const leaderChanges = planLeaders(edit, changes, managed);
    const roleChanges = await planRoles(edit, changes);
    const readOnly = await planReadOnly(edit, changes);
    assertCrossNamesFree(edit, crossChanges);
    const impact = await membership.change(ctx, me, edit.memberships, {
      dryRun,
      cross: edit.cross,
      byLeader: !edit.isAdmin,
    });
    if (!dryRun) {
      await saveReadOnly(ctx, me, readOnly);
      await saveRoles(me, roleChanges);
      await saveCrossAndLeaders(edit, crossChanges, leaderChanges);
      await tellAdmin(ctx, edit, impact);
    }
    const roChanges = readOnly.planned.map(({ returned, ...item }) => ({
      ...item,
      returnedCards: returned.map(keyOf),
    }));
    return {
      dryRun,
      impact,
      crossChanges,
      leaderChanges,
      roleChanges,
      roChanges,
    };
  }

  // ---------- 預設以外的工作區：只能設跨專案角色 ----------
  function readCrossChanges(body: Body) {
    const { changes } = body;
    if (
      !Array.isArray(changes) ||
      !changes.length ||
      Object.keys(body).some((key) => key !== "changes")
    )
      throw invalid("changes 需為非空陣列");
    return changes as unknown[];
  }
  function readCrossChange(given: unknown, seen: Set<string>) {
    const { id, crossRole, ...others }: Record<string, unknown> = Object(given);
    if (
      typeof id !== "string" ||
      typeof crossRole !== "boolean" ||
      seen.has(id) ||
      Object.keys(others).length
    )
      throw invalid("每位成員只能設定一次跨專案角色");
    seen.add(id);
    return { id, isOn: crossRole };
  }
  async function changeWorkspaceCross(
    ctx: RequestScope,
    me: Person,
    body: Body,
  ) {
    await requireAdmin(ctx, me, "設定跨專案角色");
    const workspace = workspaceOf(me);
    const given = readCrossChanges(body);
    await loadProjects();
    const joining = openProjects(workspace);
    const rows = await orm
      .select({ id: participants.id, projects: participants.projects })
      .from(participants)
      .innerJoin(
        workspace_members,
        eq(workspace_members.participant_id, participants.id),
      )
      .where(
        and(
          eq(workspace_members.workspace_id, workspace),
          ne(workspace_members.role, "removed"),
          eq(participants.kind, "human"),
          eq(participants.status, "active"),
        ),
      );
    const members = new Map(rows.map((row) => [row.id, row]));
    const at = nowIso();
    const seen = new Set<string>();
    const changes: Statement[] = [];
    for (const item of given) {
      const { id, isOn } = readCrossChange(item, seen);
      const person = members.get(id);
      if (!person)
        throw new ApiError(404, "NOT_FOUND", "找不到啟用中的工作區成員");
      if (!isOn && id === me.id)
        throw new ApiError(
          400,
          "ADMIN_CROSS_ROLE",
          "管理員本人不能關掉自己的跨專案角色",
        );
      const isStillMember = conditions.someMember(
        workspace,
        eq(participants.id, id),
        ne(workspace_members.role, "removed"),
        eq(participants.projects, person.projects),
      );
      changes.push(
        writes.assertEvent(
          and(
            conditions.workspaceAdmin(workspace, me.id),
            isStillMember,
          ) as typeof isStillMember,
          writes.event(
            me,
            "workspace.cross_role",
            id,
            null,
            { enabled: isOn },
            at,
          ),
        ),
        ...(isOn
          ? joinAll(workspace, person, joining, at)
          : [
              asStatement(
                orm
                  .delete(app_settings)
                  .where(eq(app_settings.key, crossKey(workspace, id))),
              ),
            ]),
      );
    }
    await writes.together(workspace, changes);
    forgetPeople(ctx);
    return respond(ctx);
  }
  function joinAll(
    workspace: string,
    person: Pick<Person, "id" | "projects">,
    joining: string[],
    at: string,
  ) {
    const next = [...new Set([...listOf(person), ...joining])].join(",");
    const mark = orm
      .insert(app_settings)
      .values({ key: crossKey(workspace, person.id), value: "1" })
      .onConflictDoNothing();
    const join = orm
      .update(participants)
      .set({ projects: next, updated_at: at, version: nextVersion })
      .where(eq(participants.id, person.id));
    return [
      asStatement(mark),
      ...(next === person.projects ? [] : [asStatement(join)]),
    ];
  }
  /** PUT /api/members/matrix */
  async function put(ctx: RequestScope, me: Person, body: Body) {
    if (workspaceOf(me) !== HOME) return changeWorkspaceCross(ctx, me, body);
    return respondTo(ctx, me, await change(ctx, me, body));
  }
  return { change, put };
}
export type MemberMatrix = ReturnType<typeof memberMatrix>;
