// 從現行欄位算出應有的授權列（access_grants）
import type { ByProject } from "../api.ts";
import type {
  access_grants,
  participants,
  workspace_members,
} from "../db/schema.ts";

type Role = Pick<
  typeof access_grants.$inferInsert,
  "subject_id" | "resource_type" | "resource_id" | "role"
>;
type Named<Table, Column extends keyof Table> = Pick<Table, Column>;
interface Source {
  participants: Named<
    typeof participants.$inferSelect,
    | "id"
    | "kind"
    | "status"
    | "workspace_id"
    | "workspace_removed_at"
    | "is_admin"
    | "platform_role"
    | "projects"
  >[];
  memberships: Named<
    typeof workspace_members.$inferSelect,
    "workspace_id" | "participant_id" | "role"
  >[];
  projects: { id: string }[];
  leaders: ByProject<string[]>;
  readOnly: ByProject<string[]>;
}
const listOf = (value: string | null) =>
  (value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
export const grantKey = (row: Role) =>
  JSON.stringify([row.subject_id, row.resource_type, row.resource_id]);

export function projectGrants(source: Source) {
  const rows = new Map<string, Role>();
  const known = new Set(source.projects.map(({ id }) => id));
  const add = (subject: string, type: string, id: string, role: string) => {
    const row = {
      subject_id: subject,
      resource_type: type,
      resource_id: id,
      role,
    };
    rows.set(grantKey(row), row);
  };
  const roleIn = (person: string, project: string) => {
    if (source.readOnly[project]?.includes(person)) return "viewer";
    return source.leaders[project]?.includes(person) ? "admin" : "member";
  };
  for (const person of source.participants) {
    const { id, kind } = person;
    if (kind === "system" || person.status === "deleted") continue;
    const isHuman = kind === "human";
    const home = person.workspace_id || "default";
    if (isHuman && person.platform_role === "admin")
      add(id, "platform", "*", "admin");
    if (home === "default" ? !person.workspace_removed_at : !isHuman) {
      const isAdmin = isHuman && Number(person.is_admin) === 1;
      add(id, "workspace", home, isAdmin ? "admin" : "member");
    }
    for (const project of listOf(person.projects))
      if (known.has(project))
        add(id, "project", project, isHuman ? roleIn(id, project) : "member");
  }
  for (const { workspace_id, participant_id, role } of source.memberships)
    if (role !== "removed")
      add(
        participant_id,
        "workspace",
        workspace_id,
        role === "admin" ? "admin" : "member",
      );
  return rows;
}
