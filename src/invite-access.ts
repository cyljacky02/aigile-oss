// 邀請裡設好的負責人、唯讀、角色，在他加入時寫進名單
import { inArray } from "drizzle-orm";
import type { Statement } from "./api.ts";
import { saveSetting } from "./app-settings.ts";
import { asStatement, type Orm } from "./db/client.ts";
import { app_settings } from "./db/schema.ts";
import {
  LEADERS,
  type PeopleByProject,
  type PermissionLists,
  READ_ONLY,
  ROLES,
  type RolesByPerson,
} from "./permission-lists.ts";

interface Preset {
  project: string;
  role: "member" | "viewer" | "admin";
  title: string;
}
interface Deps {
  orm: Orm;
  lists: PermissionLists;
  PROJECTS: string[];
}

export function inviteAccess({ orm, lists, PROJECTS }: Deps) {
  /** 專案 → 角色。專案封存了就略過 */
  async function addRoles(id: string, given: Record<string, unknown> | null) {
    const roles = Object.entries(given ?? {})
      .map(([project, role]) => [
        project,
        String(role || "")
          .trim()
          .slice(0, 10),
      ])
      .filter(([project, role]) => role && PROJECTS.includes(project));
    if (!roles.length) return;
    const saved = await lists.roles.load(true);
    await lists.saveRoles({
      ...saved,
      [id]: { ...saved[id], ...Object.fromEntries(roles) },
    });
  }
  async function addReadOnly(id: string, projects: string[]) {
    const next = { ...(await lists.readOnly.load(true)) };
    for (const project of projects)
      if (PROJECTS.includes(project))
        next[project] = [...new Set([...(next[project] ?? []), id])];
    await saveSetting(orm, READ_ONLY, JSON.stringify(next));
    await lists.readOnly.load(true);
  }
  /** 跟加入一起存的。conditions：名單還是剛才讀到的才存，免得蓋掉別人的 */
  async function plan(id: string, presets: Preset[]) {
    if (!presets.length) return { statements: [], conditions: [], args: [] };
    const keys = [LEADERS, READ_ONLY, ROLES];
    const rows = await orm
      .select()
      .from(app_settings)
      .where(inArray(app_settings.key, keys));
    const saved = keys.map((key) => rows.find((row) => row.key === key)?.value);
    /** 壞掉就停下，不能蓋掉 */
    const listOf = <List extends object>(text: string | undefined) =>
      ((JSON.parse(text || "{}") as List | null) ?? {}) as List;
    const leaders = listOf<PeopleByProject>(saved[0]);
    const viewers = listOf<PeopleByProject>(saved[1]);
    const roles = listOf<RolesByPerson>(saved[2]);
    const mine = { ...roles[id] };
    const listed = (ids: string[] | undefined, isIn: boolean) => [
      ...(ids ?? []).filter((other) => other !== id),
      ...(isIn ? [id] : []),
    ];
    for (const { project, role, title } of presets) {
      leaders[project] = listed(leaders[project], role === "admin");
      viewers[project] = listed(viewers[project], role === "viewer");
      if (title) mine[project] = title;
      else delete mine[project];
    }
    roles[id] = mine;
    const next = [leaders, viewers, roles];
    return {
      statements: keys.map((key, i): Statement =>
        asStatement(saveSetting(orm, key, JSON.stringify(next[i]))),
      ),
      // 登入還用 SQL 文字寫條件
      conditions: keys.map(
        () =>
          "COALESCE((SELECT value FROM app_settings WHERE key = ?), '') = ?",
      ),
      args: keys.flatMap((key, i) => [key, saved[i] ?? ""]),
    };
  }
  return { addRoles, addReadOnly, plan };
}
