// 每個專案的負責人、唯讀成員，和每個人在各專案的角色。各是 app_settings 的一筆 JSON，
// 幾乎每個請求都要看，所以放在記憶體。別台伺服器改過的話，請求開始時就會清掉（shared-changes.ts）；
// 排程和背景工作不經過那裡，所以最多也只放十秒。要改、要管理的時候一定重讀
import { and, eq } from "drizzle-orm";
import type { ByProject, Person } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import type { changeTracker } from "../change-tracker.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, participants } from "../db/schema.ts";

export const LEADERS = "project_leaders";
export const READ_ONLY = "read_only";
export const ROLES = "project_roles";
const KEEP_MS = 10_000;

/** 專案 → 成員 id */
export type PeopleByProject = ByProject<string[]>;
/** 成員 id → 專案 → 角色 */
export type RolesByPerson = Record<string, ByProject<string> | undefined>;
export type Changes = ReturnType<typeof changeTracker>;

/** 這筆設定的文字；沒有是 undefined */
export async function readSetting(orm: Orm, key: string) {
  const [row] = await orm
    .select({ value: app_settings.value })
    .from(app_settings)
    .where(eq(app_settings.key, key));
  return row?.value;
}
/** 沒有、壞掉、是 null 都當成空的 */
export function parseList<Value extends object>(text: string | undefined) {
  try {
    return ((JSON.parse(text || "{}") as Value | null) ?? {}) as Value;
  } catch {
    return {} as Value;
  }
}
/** 放十秒。別的請求正在改的時候不重讀：讀到的是舊的，他改完會清掉 */
export function keptBriefly<Value>(
  empty: Value,
  read: () => Promise<Value>,
  changes: Changes,
) {
  let value = empty;
  let readAt = 0;
  /** 清掉幾次。讀到一半被清掉的話，讀到的可能是舊的 */
  let generation = 0;
  return {
    /** 記憶體裡的，要先 load */
    now: () => value,
    async load(force = false) {
      const isFresh = Date.now() - readAt < KEEP_MS;
      if (!force && (isFresh || (readAt && changes.byOther()))) return value;
      for (;;) {
        const started = generation;
        const latest = await read();
        if (started !== generation) continue;
        value = latest;
        readAt = Date.now();
        return value;
      }
    },
    /** 剛存好的 */
    set(next: Value) {
      value = next;
      readAt = Date.now();
    },
    forget() {
      generation++;
      readAt = 0;
    },
  };
}

interface Deps {
  orm: Orm;
  changes: Changes;
  PROJECTS: string[];
  projectsOf(person: Person): string[];
  /** 這些人裡面的管理員 */
  adminIds(people: Map<string, Person>): Set<string>;
  invalidatePeople(): void;
}

export function permissionLists({
  orm,
  changes,
  PROJECTS,
  projectsOf,
  adminIds,
  invalidatePeople,
}: Deps) {
  const kept = <Value extends object>(read: () => Promise<Value>) =>
    keptBriefly({} as Value, read, changes);
  const leaders = kept(async () =>
    parseList<PeopleByProject>(await readSetting(orm, LEADERS)),
  );
  const readOnly = kept(async () =>
    parseList<PeopleByProject>(await readSetting(orm, READ_ONLY)),
  );
  const roles = kept(async () => {
    const saved = await readSetting(orm, ROLES);
    if (saved !== undefined) return parseList<RolesByPerson>(saved);
    await createRoles();
    return parseList<RolesByPerson>(await readSetting(orm, ROLES));
  });

  /** 還沒有專案角色的舊站：每個人原本的角色，帶到他的每個專案。管理員在所有專案，不帶 */
  async function createRoles() {
    const humans = (await orm
      .select()
      .from(participants)
      .where(
        and(eq(participants.kind, "human"), eq(participants.status, "active")),
      )) as Person[];
    const admins = adminIds(new Map(humans.map((human) => [human.id, human])));
    const first: RolesByPerson = {};
    for (const human of humans) {
      const role = (human.role ?? "").trim().slice(0, 10);
      if (!role || admins.has(human.id)) continue;
      first[human.id] = Object.fromEntries(
        projectsOf(human).map((project) => [project, role]),
      );
    }
    await orm
      .insert(app_settings)
      .values({ key: ROLES, value: JSON.stringify(first) })
      .onConflictDoNothing();
  }
  async function saveRoles(next: RolesByPerson) {
    await saveSetting(orm, ROLES, JSON.stringify(next));
    roles.set(next);
    invalidatePeople();
  }

  const leads = (id: string, project: string) =>
    !!leaders.now()[project]?.includes(id);
  const roleIn = (id: string, project: string) =>
    roles.now()[id]?.[project] || "";
  return {
    leaders,
    readOnly,
    roles,
    saveRoles,
    leads,
    /** 他負責的專案，不含封存的 */
    ledBy: (id: string) =>
      Object.keys(leaders.now()).filter(
        (project) => leads(id, project) && PROJECTS.includes(project),
      ),
    /** 人看專案角色，AI 看自己的角色 */
    titleOf: (person: Person, project: string) =>
      person.kind === "human" ? roleIn(person.id, project) : person.role || "",
    /** 流程用來找「誰是這個角色」 */
    roleNamesIn: (person: Person, project: string) =>
      (person.kind === "ai"
        ? [person.role_key, person.role]
        : [roleIn(person.id, project)]
      ).filter(Boolean),
    /** 專案 → 角色，沒設定是空字串；AI 沒有 */
    rolesOf: (person: Person) =>
      person.kind === "human"
        ? Object.fromEntries(
            projectsOf(person).map((project) => [
              project,
              roleIn(person.id, project),
            ]),
          )
        : undefined,
    forget() {
      for (const list of [leaders, readOnly, roles]) list.forget();
    },
  };
}
export type PermissionLists = ReturnType<typeof permissionLists>;
