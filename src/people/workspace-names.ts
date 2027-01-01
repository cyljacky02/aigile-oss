// 工作區裡的名稱不能重複。同一個人在不同工作區可以用不同的名稱
import {
  and,
  eq,
  isNotNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { ApiError } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { participants, workspace_members } from "../db/schema.ts";

const MAX_LENGTH = 40;
const isSame = (column: unknown, name: string) =>
  sql`lower(${column}) = lower(${name})`;

export function workspaceNames(orm: Orm) {
  const { display_name, role } = workspace_members;
  const isActive = eq(participants.status, "active");

  /** except：這個人自己不算 */
  function holders(name: string, workspace: string, except: string) {
    const isMember = and(
      eq(workspace_members.workspace_id, workspace),
      eq(workspace_members.participant_id, participants.id),
    );
    const isShown = and(ne(role, "removed"), isSame(display_name, name));
    return orm
      .select({ id: participants.id })
      .from(participants)
      .leftJoin(workspace_members, isMember)
      .where(
        and(
          ne(participants.id, except),
          isActive,
          ne(participants.kind, "system"),
          or(isSame(participants.name, name), isShown),
        ),
      )
      .limit(1);
  }
  const isTaken = async (name: string, workspace: string, except: string) =>
    (await holders(name, workspace, except)).length > 0;
  async function suggest(name: string, workspace: string, except: string) {
    for (let number = 2; number <= 99; number++) {
      const suffix = `-${number}`;
      const other = name.slice(0, MAX_LENGTH - suffix.length) + suffix;
      if (!(await isTaken(other, workspace, except))) return other;
    }
    return undefined;
  }
  return {
    /** 跟寫入放在同一句再查一次用的條件 */
    isFree: (name: string, workspace: string, except: string) =>
      notExists(holders(name, workspace, except)),
    async assertFree(name: string, workspace: string, except = "") {
      if (!(await isTaken(name, workspace, except))) return;
      const suggestion = await suggest(name, workspace, except);
      throw new ApiError(
        409,
        "NAME_TAKEN",
        `「${name}」已有人使用，請換一個名稱`,
        { field: "name", suggestion },
      );
    },
    /** 用這個名稱、已經被移出這個工作區的人 */
    async findRemoved(name: string, workspace: string) {
      const isHuman = eq(participants.kind, "human");
      const isHome: SQL | undefined = and(
        eq(participants.workspace_id, "default"),
        isNotNull(participants.workspace_removed_at),
        isSame(participants.name, name),
      );
      const isRemoved = and(
        eq(workspace_members.workspace_id, workspace),
        eq(role, "removed"),
        isSame(sql`coalesce(${display_name}, ${participants.name})`, name),
      );
      const people = orm
        .select({ id: participants.id })
        .from(participants)
        .$dynamic();
      const found =
        workspace === "default"
          ? people.where(and(isHome, isHuman, isActive))
          : people
              .innerJoin(
                workspace_members,
                eq(workspace_members.participant_id, participants.id),
              )
              .where(and(isRemoved, isHuman, isActive));
      const [person] = await found.limit(1);
      return person ? person.id : null;
    },
  };
}
export type WorkspaceNames = ReturnType<typeof workspaceNames>;
