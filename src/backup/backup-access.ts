// 備份包含整個站的資料，所以只有每個工作區都管得到、私人專案也都看得到的人能備份和匯入
import { and, eq, isNull } from "drizzle-orm";
import { ApiError, type Person } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { projects, workspace_members, workspaces } from "../db/schema.ts";

interface Deps {
  orm: Orm;
  isPlatformAdmin(me: Person): boolean;
  /** 加入的專案；管理員是自己工作區的全部 */
  accessList(me: Person): string[];
}

export function backupAccess({ orm, isPlatformAdmin, accessList }: Deps) {
  async function managedBy(me: Person) {
    if (!isPlatformAdmin(me)) return ["default"];
    const rows = await orm
      .select({ id: workspace_members.workspace_id })
      .from(workspace_members)
      .where(
        and(
          eq(workspace_members.participant_id, me.id),
          eq(workspace_members.role, "admin"),
        ),
      );
    return ["default", ...rows.map(({ id }) => id)];
  }
  /** 要先確認他是管理員 */
  return async function assertWholeSite(me: Person) {
    const managed = await managedBy(me);
    const visible = accessList(me);
    const all = await orm.select({ id: workspaces.id }).from(workspaces);
    const kept = await orm
      .select({
        id: projects.id,
        workspace: projects.workspace_id,
        visibility: projects.visibility,
      })
      .from(projects)
      .where(isNull(projects.purged_at));
    const isAll =
      all.every(({ id }) => managed.includes(id)) &&
      kept.every(
        ({ id, workspace, visibility }) =>
          managed.includes(workspace) &&
          (visibility !== "private" || visible.includes(id)),
      );
    if (!isAll)
      throw new ApiError(
        403,
        "BACKUP_SCOPE",
        "備份與匯入需要所有工作區的管理權與私人專案的明確存取權",
      );
  };
}
