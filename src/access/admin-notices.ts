// 刪除專案、清空訊息之後，通知其他管理員
import { and, eq, isNull, ne, or } from "drizzle-orm";
import type { Person, Statement } from "../api.ts";
import { asStatement, type Orm } from "../db/client.ts";
import {
  account_notices,
  participants,
  projects,
  workspace_members,
} from "../db/schema.ts";
import type { Project } from "../projects/project-names.ts";

interface Deps {
  orm: Orm;
  randId(prefix: string): string;
  workspaceOf(me: Person): string;
  /** 私人專案只有看得到的人知道 */
  canDiscover(project: Project, person: Person, workspace: string): boolean;
}

export function adminNotices({ orm, randId, workspaceOf, canDiscover }: Deps) {
  async function readOtherAdmins(me: Person, workspace: string) {
    const isOther = and(
      eq(participants.kind, "human"),
      eq(participants.status, "active"),
      ne(participants.id, me.id),
    );
    if (workspace === "default")
      return orm
        .select()
        .from(participants)
        .where(
          and(
            isOther,
            eq(participants.workspace_id, workspace),
            isNull(participants.workspace_removed_at),
            or(
              eq(participants.is_admin, 1),
              eq(participants.platform_role, "admin"),
            ),
          ),
        );
    const rows = await orm
      .select({ person: participants })
      .from(participants)
      .innerJoin(
        workspace_members,
        eq(workspace_members.participant_id, participants.id),
      )
      .where(
        and(
          isOther,
          eq(workspace_members.workspace_id, workspace),
          eq(workspace_members.role, "admin"),
        ),
      );
    return rows.map(({ person }) => person);
  }
  /** 跟刪除放在同一批寫入；沒有別的管理員就沒有要寫的 */
  return async function noticesFor(
    me: Person,
    projectId: string,
    kind: "project_deleted" | "project_messages_cleared",
    at: string,
  ): Promise<Statement[]> {
    const workspace = workspaceOf(me);
    const [project] = await orm
      .select()
      .from(projects)
      .where(
        and(eq(projects.id, projectId), eq(projects.workspace_id, workspace)),
      );
    if (!project) return [];
    const admins = await readOtherAdmins(me, workspace);
    const told = admins.filter((person) =>
      canDiscover(project, person as Person, workspace),
    );
    return told.map(({ id }) =>
      asStatement(
        orm.insert(account_notices).values({
          id: randId("ntc"),
          participant_id: id,
          kind,
          detail: project.name.slice(0, 200),
          created_at: Date.parse(at),
        }),
      ),
    );
  };
}
