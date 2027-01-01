// 寫入當下重查的條件：這個人現在還是管理員、除了他還有別的管理員。
// 查完到寫入之間資格可能剛好被拿掉，所以跟寫入放在同一句
import { and, eq, exists, isNull, ne, or, type SQL } from "drizzle-orm";
import type { Orm } from "../db/client.ts";
import { participants, workspace_members } from "../db/schema.ts";

export const HOME = "default";

export function adminConditions(orm: Orm) {
  const isActiveHuman = and(
    eq(participants.kind, "human"),
    eq(participants.status, "active"),
  );
  const somePerson = (...conditions: (SQL | undefined)[]) =>
    exists(
      orm
        .select({ id: participants.id })
        .from(participants)
        .where(and(isActiveHuman, ...conditions)),
    );
  /** 預設以外的工作區，資格另外記在 workspace_members */
  const someMember = (workspace: string, ...conditions: (SQL | undefined)[]) =>
    exists(
      orm
        .select({ id: participants.id })
        .from(workspace_members)
        .innerJoin(
          participants,
          eq(participants.id, workspace_members.participant_id),
        )
        .where(
          and(
            eq(workspace_members.workspace_id, workspace),
            isActiveHuman,
            ...conditions,
          ),
        ),
    );
  const isPlatform = eq(participants.platform_role, "admin");
  const isHomeAdmin = (workspace: string) =>
    and(
      eq(participants.workspace_id, workspace),
      isNull(participants.workspace_removed_at),
      eq(participants.is_admin, 1),
    );
  const isMemberAdmin = eq(workspace_members.role, "admin");

  const platformAdmin = (id: string) =>
    somePerson(eq(participants.id, id), isPlatform);
  const anotherHomeAdmin = (workspace: string, id: string) =>
    somePerson(ne(participants.id, id), isHomeAdmin(workspace));
  return {
    somePerson,
    someMember,
    platformAdmin,
    /** 平台管理員也算 */
    workspaceAdmin: (workspace: string, id: string) =>
      or(
        platformAdmin(id),
        workspace === HOME
          ? somePerson(eq(participants.id, id), isHomeAdmin(workspace))
          : someMember(workspace, eq(participants.id, id), isMemberAdmin),
      ) as SQL,
    anotherPlatformAdmin: (id: string) =>
      somePerson(ne(participants.id, id), isPlatform),
    /** 主要工作區是這個、標成管理員的 */
    anotherHomeAdmin,
    anotherWorkspaceAdmin: (workspace: string, id: string) =>
      workspace === HOME
        ? anotherHomeAdmin(workspace, id)
        : someMember(workspace, ne(participants.id, id), isMemberAdmin),
  };
}
export type AdminConditions = ReturnType<typeof adminConditions>;
