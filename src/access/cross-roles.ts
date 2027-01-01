// 跨專案角色：固定屬於所有專案的人，由管理員在「成員與權限」開關
import { and, eq, ne, sql } from "drizzle-orm";
import type { People, Person } from "../api.ts";
import { saveSetting } from "../app-settings.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, participants, workspace_members } from "../db/schema.ts";
import type { CrossRoles } from "../people/membership.ts";
import {
  type Changes,
  keptBriefly,
  parseList,
  readSetting,
} from "./permission-lists.ts";
import { workspaceOf } from "./workspace-admins.ts";

export const CROSS = "cross_roles";
interface Saved {
  add?: string[];
  remove?: string[];
  /** 什麼時候把舊規則寫成名單；沒有就是還沒 */
  frozen?: string;
}
interface Deps {
  orm: Orm;
  changes: Changes;
  nowIso(): string;
  inTransaction<Result>(work: () => Promise<Result>): Promise<Result>;
  invalidatePeople(): void;
}

/** 其他工作區每個人各一筆，離開時一起刪，重新加入才不會沿用原本的權限 */
export const workspaceCrossKey = (workspace: string, id: string) =>
  `workspace_cross:${workspace}:${id}`;

/** 以前 PO、SM 自動跨專案 */
const wasCross = ({ role_key, role }: Person) =>
  [role_key, (role ?? "").trim().toUpperCase()].some((name) =>
    ["PO", "SM"].includes(name ?? ""),
  );

export function crossRoles({
  orm,
  changes,
  nowIso,
  inTransaction,
  invalidatePeople,
}: Deps) {
  const read = async () => parseList<Saved>(await readSetting(orm, CROSS));
  /** 第一次載入：照以前的規則寫成固定名單，現有的人不變，之後加入的人不再自動跨專案 */
  const freeze = () =>
    inTransaction(async () => {
      const saved = await read();
      if (saved.frozen) return saved; // 別台伺服器剛寫好
      const active = (await orm
        .select()
        .from(participants)
        .where(
          and(
            eq(participants.status, "active"),
            ne(participants.kind, "system"),
          ),
        )) as Person[];
      const removed = new Set(saved.remove);
      const add = new Set(saved.add);
      for (const person of active)
        if (wasCross(person) && !removed.has(person.id)) add.add(person.id);
      const next: Saved = { add: [...add], remove: [], frozen: nowIso() };
      await saveSetting(orm, CROSS, JSON.stringify(next));
      invalidatePeople();
      return next;
    });
  const list = keptBriefly<CrossRoles>(
    { add: new Set(), remove: new Set(), frozen: null },
    async () => {
      const saved = await read();
      const { add, remove, frozen } = saved.frozen ? saved : await freeze();
      return {
        add: new Set(add),
        remove: new Set(remove),
        frozen: frozen ?? null,
      };
    },
    changes,
  );
  /** 其他工作區：在那裡有跨專案角色、還沒離開的人 */
  async function idsIn(workspace: string) {
    const { participant_id } = workspace_members;
    const key = sql`${workspaceCrossKey(workspace, "")}::text || ${participant_id}`;
    const rows = await orm
      .select({ id: participant_id })
      .from(workspace_members)
      .innerJoin(participants, eq(participants.id, participant_id))
      .innerJoin(app_settings, eq(app_settings.key, key))
      .where(
        and(
          eq(workspace_members.workspace_id, workspace),
          ne(workspace_members.role, "removed"),
          eq(participants.status, "active"),
          eq(participants.kind, "human"),
        ),
      );
    return rows.map(({ id }) => id);
  }
  /** cross：還沒存的名單；沒有就用目前的 */
  const has = ({ id, status, kind }: Person, cross = list.now()) =>
    status === "active" &&
    kind !== "system" &&
    cross.add.has(id) &&
    !cross.remove.has(id);
  const isHere = (person: Person, workspace: string) =>
    workspaceOf(person) === workspace && !person.workspace_removed_at;
  /** 這個人在工作區裡有沒有跨專案角色 */
  async function membersIn(workspace: string) {
    await list.load();
    if (workspace === "default")
      return (person: Person) => isHere(person, workspace) && has(person);
    const ids = new Set(await idsIn(workspace));
    return ({ id }: Person) => ids.has(id);
  }
  return {
    load: list.load,
    idsIn,
    membersIn,
    /** 同 idsIn，預設工作區從成員表找；名單要先載入 */
    idsAmong: async (people: People, workspace: string) =>
      workspace === "default"
        ? [...people.values()]
            .filter((person) => has(person) && isHere(person, workspace))
            .map(({ id }) => id)
        : idsIn(workspace),
    forget: list.forget,
    has,
  };
}
