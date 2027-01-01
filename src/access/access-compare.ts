// 新舊權限比對：把一個請求的人現在能做什麼，交給 access-shadow.ts 跟授權列比。只記錄，失敗也不影響請求
import { eq } from "drizzle-orm";
import type { createAccessShadow } from "./access-shadow.ts";
import type { Orm } from "../db/client.ts";
import { participants } from "../db/schema.ts";
import type { PermissionLists } from "./permission-lists.ts";
import type { ProjectRows } from "../projects/project-rows.ts";
import type { ProjectVisibility } from "./project-visibility.ts";
import { type Someone, workspaceOf } from "./workspace-admins.ts";
import { failureOf } from "../db/client.ts";

const GAP_MS = 5_000;
const MAX_REMEMBERED = 5_000;

interface Deps {
  orm: Orm;
  shadow: Pick<ReturnType<typeof createAccessShadow>, "compare">;
  /** 測試用：每個請求都比，不是每人五秒一次 */
  isEveryTime: boolean;
  projects: Pick<ProjectRows, "load" | "rows" | "find">;
  lists: Pick<PermissionLists, "leaders" | "readOnly">;
  visibility: Pick<ProjectVisibility, "canDiscover" | "listOf">;
  isReadOnly(person: Someone, project: string): boolean;
  canManageProject(me: Someone, project: string): boolean;
}

export function accessCompare({
  orm,
  shadow,
  isEveryTime,
  projects,
  lists,
  visibility: { canDiscover, listOf },
  isReadOnly,
  canManageProject,
}: Deps) {
  /** 每個人上次比對的時間 */
  const seen = new Map<string, number>();

  async function readLegacy(me: Someone, fresh: boolean) {
    await Promise.all([
      projects.load(fresh ? "fresh" : false),
      lists.leaders.load(fresh),
      lists.readOnly.load(fresh),
    ]);
    let actor = me;
    if (fresh) {
      const [saved] = await orm
        .select()
        .from(participants)
        .where(eq(participants.id, me.id));
      const { selectedWorkspaceId, selectedWorkspaceRole } = me;
      actor = {
        ...me,
        ...(saved as Someone | undefined),
        ...(selectedWorkspaceId
          ? { selectedWorkspaceId, selectedWorkspaceRole }
          : {}),
      };
    }
    const workspace = workspaceOf(actor);
    return {
      me: actor,
      projects: projects
        .rows()
        .filter((row) => workspaceOf(row) === workspace)
        .map(({ id, visibility }) => ({ id, workspace, visibility })),
      decide({ id }: { id: string }) {
        const discover = canDiscover(projects.find(id), actor);
        const read = listOf(actor).includes(id);
        return {
          discover,
          read,
          write: read && !isReadOnly(actor, id),
          manage: discover && canManageProject(actor, id),
        };
      },
    };
  }
  return async (me: Someone, path: string) => {
    const now = Date.now();
    if (!isEveryTime && now - (seen.get(me.id) ?? 0) < GAP_MS) return;
    if (seen.size > MAX_REMEMBERED) seen.clear();
    seen.set(me.id, now);
    try {
      await shadow.compare((fresh) => readLegacy(me, fresh));
    } catch (error) {
      console.error("權限比對失敗", path, failureOf(error));
    }
  };
}
