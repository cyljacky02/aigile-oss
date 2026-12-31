// 改成員屬於哪些專案（一人或多人）。移出專案時，他在那裡沒做完的卡退回待處理、改成沒人負責；
// 名下的 AI 跟著移出，因為 AI 的專案不能超出所屬的人
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  ApiError,
  type ByProject,
  type People,
  type Person,
  type RequestScope,
  type Statement,
} from "./api.ts";
import * as cardState from "./card-state.js";
import { UNFINISHED, type Card } from "./card-view.ts";
import { anyOf, asStatement, databaseError, type Orm } from "./db/client.ts";
import { cards, participants, project_events, projects } from "./db/schema.ts";

/** 跨專案角色的名單：固定屬於所有專案 */
export interface CrossRoles {
  add: Set<string>;
  remove: Set<string>;
  frozen: string | null;
}
export interface MembershipChange {
  id: string;
  /** 改完之後的專案 */
  projects: unknown;
  /** 可以一個專案都沒有；AI 還要 allowEmptyAi */
  allowEmpty?: boolean;
  allowEmptyAi?: boolean;
  /** 只加入，不移出 */
  keepExisting?: boolean;
}
export interface Impact {
  participantId: string;
  name: string;
  added: string[];
  removed: string[];
  /** 退回待處理的卡號 */
  returnedCards: string[];
}
interface Options {
  /** 只看影響，不存 */
  dryRun?: boolean;
  /** 這次一起改的跨專案名單；沒有就用目前的 */
  cross?: CrossRoles;
  /** 專案負責人改的，紀錄會寫出來 */
  byLeader?: boolean;
  /** 自己加入公開專案：存的當下專案還是公開的才算 */
  openJoinProject?: string;
}
interface Deps {
  orm: Orm;
  /** 卡片狀態的 SQL 由 card-state.js 組，要跟成員一起存 */
  db: { batch(statements: Statement[]): Promise<unknown> };
  nowIso(): string;
  loadProjects(): Promise<unknown>;
  loadCross(): Promise<CrossRoles>;
  /** ids：一定要讀得到的人 */
  peopleMap(ctx: RequestScope, ids?: string[]): Promise<People>;
  forgetPeople(ctx: RequestScope): void;
  /** 沒封存的專案 */
  PROJECTS: string[];
  nameOf(project: string): string;
  /** 目前的專案，含已封存 */
  listOf(person: Person): string[];
  readProjects(value: unknown): string[];
  /** 操作的人看不到的專案 */
  isHidden(me: Person, project: string): boolean;
  isCross(person: Person, cross: CrossRoles): boolean;
  /** 雲端 AI 只能屬於一個專案；不行就丟錯 */
  checkCloudAi(id: string, projects: string[]): Promise<unknown>;
  keyOf(card: Card): string;
  readPersonRoles(): Promise<Record<string, ByProject<string> | undefined>>;
  savePersonRoles(
    roles: Record<string, ByProject<string> | undefined>,
  ): Promise<unknown>;
}
interface Plan extends Pick<Impact, "added" | "removed"> {
  target: Person;
  next: string[];
  returned: Card[];
}

const missingProject = () => new ApiError(404, "NOT_FOUND", "找不到這個專案");
export const isMember = (person: Person | undefined): person is Person =>
  person?.status === "active" && person.kind !== "system";

export function membership({
  orm,
  db,
  nowIso,
  loadProjects,
  loadCross,
  peopleMap,
  forgetPeople,
  PROJECTS,
  nameOf,
  listOf,
  readProjects,
  isHidden,
  isCross,
  checkCloudAi,
  keyOf,
  readPersonRoles,
  savePersonRoles,
}: Deps) {
  const activeOf = (person: Person) =>
    listOf(person).filter((id) => PROJECTS.includes(id));
  const namesOf = (ids: string[]) => ids.map(nameOf).join("、");

  /** 人移出的專案，名下的 AI 也移出 */
  function withTheirAis(me: Person, people: People, given: MembershipChange[]) {
    const changes = new Map(given.map((change) => [change.id, change]));
    for (const { id, projects: next } of given) {
      const owner = people.get(id);
      if (owner?.kind !== "human" || !Array.isArray(next)) continue;
      const lost = activeOf(owner).filter(
        (project) => !next.includes(project) && !isHidden(me, project),
      );
      if (!lost.length) continue;
      for (const ai of people.values()) {
        if (ai.kind !== "ai" || ai.status !== "active" || ai.owner_id !== id)
          continue;
        const own = changes.get(ai.id);
        const before = (own?.projects ?? activeOf(ai)) as string[];
        const kept = before.filter((project) => !lost.includes(project));
        if (kept.length === before.length) continue;
        changes.delete(ai.id); // 排到最後
        changes.set(ai.id, {
          ...own,
          id: ai.id,
          projects: kept,
          allowEmpty: true,
          allowEmptyAi: true,
        });
      }
    }
    return [...changes.values()];
  }
  function readNext(me: Person, target: Person, change: MembershipChange) {
    const { projects: given, allowEmpty, allowEmptyAi, keepExisting } = change;
    const mayBeEmpty = allowEmpty && (target.kind === "human" || allowEmptyAi);
    const isEmpty = Array.isArray(given) && !given.length;
    const next = mayBeEmpty && isEmpty ? [] : readProjects(given);
    const before = listOf(target);
    const keep = (ids: string[]) =>
      next.push(...ids.filter((id) => !next.includes(id)));
    if (keepExisting) keep(before);
    if (next.some((id) => !before.includes(id) && isHidden(me, id)))
      throw missingProject();
    // 操作的人看不到的專案，不會被順手移出
    keep(activeOf(target).filter((id) => isHidden(me, id)));
    return next;
  }
  /** AI 只能加入所屬的人也在的專案；同一批一起加入的也算 */
  function assertOwnerIsIn(
    target: Person,
    added: string[],
    people: People,
    changes: MembershipChange[],
  ) {
    const owner = people.get(target.owner_id ?? "");
    const change = changes.find(({ id }) => id === target.owner_id);
    const allowed = (change?.projects ??
      (owner ? listOf(owner) : [])) as string[];
    const outside = added.filter((id) => !allowed.includes(id));
    if (outside.length)
      throw new ApiError(
        400,
        "OWNER_NOT_IN_PROJECT",
        `${target.name} 的所屬人類 ${owner?.name || ""} 不在「${namesOf(outside)}」，AI 的專案不能超出所屬人類。`,
      );
  }
  async function planFor(
    me: Person,
    change: MembershipChange,
    {
      people,
      changes,
      cross,
    }: {
      people: People;
      changes: MembershipChange[];
      cross: CrossRoles;
    },
  ): Promise<Plan> {
    const target = people.get(change.id);
    if (!isMember(target))
      throw new ApiError(404, "NOT_FOUND", `找不到成員 ${change.id}`);
    const next = readNext(me, target, change);
    const before = activeOf(target);
    const added = next.filter(
      (id) => PROJECTS.includes(id) && !before.includes(id),
    );
    const removed = before.filter((id) => !next.includes(id));
    if (removed.length && isCross(target, cross))
      throw new ApiError(
        400,
        "CROSS_ROLE_FIXED",
        `${target.name} 是跨專案角色（PO／SM），固定屬於所有專案，不能移出「${namesOf(removed)}」。`,
      );
    if (target.kind === "ai" && (added.length || removed.length))
      await checkCloudAi(target.id, next);
    if (target.kind === "ai" && added.length)
      assertOwnerIsIn(target, added, people, changes);
    const returned = removed.length
      ? await orm
          .select()
          .from(cards)
          .where(
            and(
              eq(cards.owner_id, target.id),
              inArray(cards.status, UNFINISHED),
              anyOf(cards.project, removed),
            ),
          )
          .orderBy(asc(cards.seq))
      : [];
    return { target, next, added, removed, returned };
  }
  /** 同專案不能同名。看的是這次全部改完的樣子，所以同一批一進一出可以 */
  function assertNamesFree(plans: Plan[], people: People, cross: CrossRoles) {
    const nextOf = new Map(plans.map(({ target, next }) => [target.id, next]));
    for (const { target, added } of plans) {
      if (!added.length) continue;
      const name = target.name.toLowerCase();
      for (const other of people.values()) {
        if (
          other.id === target.id ||
          !isMember(other) ||
          other.name.toLowerCase() !== name
        )
          continue;
        const theirs = nextOf.get(other.id) ?? reachOf(other, cross);
        const shared = added.filter((id) => theirs.includes(id));
        if (shared.length)
          throw new ApiError(
            409,
            "NAME_TAKEN",
            `名稱「${target.name}」在「${namesOf(shared)}」已被使用，請先請其中一位改名再加入`,
          );
      }
    }
  }
  /** 名稱算在哪些專案；管理員和跨專案角色是全部 */
  const reachOf = (person: Person, cross: CrossRoles) =>
    isCross(person, cross) || person.is_admin === 1
      ? [...PROJECTS]
      : listOf(person);

  // ---------- 存 ----------
  const record = (
    project: string,
    me: Person,
    at: string,
    text: string | SQL<string>,
  ) =>
    asStatement(
      orm
        .insert(project_events)
        .values({ project_id: project, at, actor_id: me.id, text }),
    );
  /** 自己加入：專案不再公開，或他的資格剛被改掉，text 就是 NULL，整批取消 */
  function openJoin(
    project: string,
    me: Person,
    { target }: Plan,
    at: string,
  ): Statement[] {
    const isOpen = orm
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.id, project),
          eq(projects.archived, 0),
          eq(projects.visibility, "open"),
        ),
      );
    const isSame = orm
      .select({ id: participants.id })
      .from(participants)
      .where(
        and(
          eq(participants.id, target.id),
          eq(participants.status, "active"),
          eq(participants.projects, target.projects),
        ),
      );
    const lock = orm
      .update(projects)
      .set({ board_revision: sql`${projects.board_revision}` })
      .where(eq(projects.id, project));
    return [
      asStatement(lock),
      record(
        project,
        me,
        at,
        sql<string>`CASE WHEN EXISTS ${isOpen} AND EXISTS ${isSame} THEN ${`${me.name} 自行加入專案`} ELSE NULL END`,
      ),
    ];
  }
  function save(plan: Plan, me: Person, at: string, byLeader: boolean) {
    const { target, next, added, removed, returned } = plan;
    const who = (project: string) =>
      byLeader ? `${me.name}（${nameOf(project)} leader）` : me.name;
    const update = orm
      .update(participants)
      .set({ projects: next.join(","), updated_at: at })
      .where(eq(participants.id, target.id));
    const countIn = (project: string) => {
      const count = returned.filter((card) => card.project === project).length;
      return count ? `（${count} 張卡退回待處理）` : "";
    };
    return [
      asStatement(update),
      ...returned.flatMap((card) =>
        returnCard(
          card,
          me,
          at,
          `${target.name} 已移出「${nameOf(card.project)}」，改為未指派（狀態改為待處理）`,
        ),
      ),
      ...added.map((project) =>
        record(project, me, at, `${who(project)} 加入 ${target.name}`),
      ),
      ...removed.map((project) =>
        record(
          project,
          me,
          at,
          `${who(project)} 移除 ${target.name}${countIn(project)}`,
        ),
      ),
    ];
  }
  /** 移出專案，在那裡的角色一起清掉；之後再加入是未設定 */
  async function clearRoles(plans: Plan[]) {
    const leaving = plans.filter(({ removed }) => removed.length);
    if (!leaving.length) return;
    const roles = { ...(await readPersonRoles()) };
    const affected = leaving.filter(({ target }) => roles[target.id]);
    if (!affected.length) return;
    for (const { target, removed } of affected)
      roles[target.id] = Object.fromEntries(
        Object.entries(roles[target.id] ?? {}).filter(
          ([project]) => !removed.includes(project),
        ),
      );
    await savePersonRoles(roles);
  }

  async function change(
    ctx: RequestScope,
    me: Person,
    given: MembershipChange[],
    { dryRun = false, byLeader = false, ...options }: Options = {},
  ): Promise<Impact[]> {
    await loadProjects();
    const cross = options.cross ?? (await loadCross());
    const people = await peopleMap(
      ctx,
      given.map(({ id }) => id),
    );
    const changes = withTheirAis(me, people, given);
    const plans: Plan[] = [];
    for (const item of changes) {
      const plan = await planFor(me, item, { people, changes, cross });
      if (plan.added.length || plan.removed.length) plans.push(plan);
    }
    assertNamesFree(plans, people, cross);
    const impact = plans.map(({ target, added, removed, returned }) => ({
      participantId: target.id,
      name: target.name,
      added,
      removed,
      returnedCards: returned.map(keyOf),
    }));
    if (dryRun || !plans.length) return impact;

    const at = nowIso();
    const { openJoinProject: open } = options;
    try {
      await db.batch([
        ...(open ? openJoin(open, me, plans[0], at) : []),
        ...plans.flatMap((plan) => save(plan, me, at, byLeader)),
      ]);
    } catch (error) {
      if (open && Object(databaseError(error)).code === "23502")
        throw new ApiError(
          409,
          "JOIN_CHANGED",
          "專案可見度或成員資格已變更，請重試",
        );
      throw error;
    }
    forgetPeople(ctx);
    await clearRoles(plans);
    return impact;
  }
  return { change, activeOf, reachOf };
}
/** 卡片退回待處理、改成沒人負責 */
export function returnCard(
  card: Pick<Card, "seq">,
  me: Person,
  at: string,
  text: string,
): Statement[] {
  const reason = { by: me.id, via: "網頁", text };
  const { update, log } = cardState.transition(card, "待處理", reason, {
    at,
    set: { owner_id: null },
  });
  return [update, log] as Statement[];
}
export type Membership = ReturnType<typeof membership>;
