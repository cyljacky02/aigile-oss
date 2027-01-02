// 誰看得到哪些訊息。查清單用 scope（SQL 條件），已經讀出來的一則用 canSee；兩邊的規則要一樣
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
} from "drizzle-orm";
import type { Person } from "../api.ts";
import type { Orm } from "../db/client.ts";
import { app_settings, messages, projects } from "../db/schema.ts";

type Message = typeof messages.$inferSelect;
type Project = typeof projects.$inferSelect;
const CACHE_MS = 60_000;

interface Deps {
  orm: Orm;
  /** 沒刪除的專案，所有工作區 */
  projectRows(): Project[];
  workspaceOf(item: Person | Project): string;
  projectsOf(person: Person): string[];
  /** 看得到的私人專案 */
  accessList(me: Person): string[];
  /** 沒有加入全部專案：只看得到自己專案的，和發給全部專案的 */
  isolatedFrom(me: Person): boolean;
}

export function messageAccess({
  orm,
  projectRows,
  workspaceOf,
  projectsOf,
  accessList,
  isolatedFrom,
}: Deps) {
  let cached: { at: number; since: string } | null = null;
  /** 從什麼時候開始隔離；更早的訊息，當時已經加入的人都看得到。沒設是空字串 */
  async function isolationSince() {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.since;
    const [row] = await orm
      .select()
      .from(app_settings)
      .where(eq(app_settings.key, "isolation_since"));
    cached = { at: Date.now(), since: row?.value ?? "" };
    return cached.since;
  }
  const isHidden = (project: Project, me: Person) =>
    project.visibility === "private" && !accessList(me).includes(project.id);

  async function scope(me: Person, table = messages) {
    const hidden =
      me.kind === "system"
        ? []
        : projectRows()
            .filter((project) => isHidden(project, me))
            .map(({ id }) => id);
    const since = isolatedFrom(me) ? await isolationSince() : "";
    const mine = projectsOf(me);
    return and(
      eq(table.workspace_id, workspaceOf(me)),
      notExists(
        orm
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(eq(projects.id, table.project), isNotNull(projects.deleted_at)),
          ),
      ),
      hidden.length
        ? or(isNull(table.project), notInArray(table.project, hidden))
        : undefined,
      since
        ? or(
            mine.length ? inArray(table.project, mine) : undefined,
            and(gte(table.created_at, since), isNull(table.project)),
            and(
              lt(table.created_at, since),
              gte(table.created_at, me.created_at || ""),
            ),
          )
        : undefined,
    );
  }

  async function canSee(
    me: Person,
    message: Pick<Message, "project" | "created_at"> &
      Partial<Pick<Message, "workspace_id">>,
  ) {
    const { workspace_id: workspace, project: id, created_at: at } = message;
    if (workspace && workspace !== workspaceOf(me)) return false;
    if (id) {
      const project = projectRows().find((row) => row.id === id);
      if (
        project
          ? workspaceOf(project) !== workspaceOf(me) || isHidden(project, me)
          : await orm.$count(
              projects,
              and(eq(projects.id, id), isNotNull(projects.deleted_at)),
            )
      )
        return false;
    }
    // 先看這一個專案：大部分的人到這裡就有答案，不用比全部專案
    if ((id && projectsOf(me).includes(id)) || !isolatedFrom(me)) return true;
    const since = await isolationSince();
    if (!since) return true;
    return at >= since ? !id : at >= (me.created_at || "");
  }
  return { scope, canSee, isolationSince };
}
export type MessageAccess = ReturnType<typeof messageAccess>;
