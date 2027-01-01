// 成員在回應裡的樣子
import type { People, Person } from "../api.ts";
import { isOfficial } from "../cloud/model-providers.ts";
import { isOnline, type Member } from "./people.ts";
import type { PermissionLists } from "../access/permission-lists.ts";
import type { ProjectVisibility } from "../access/project-visibility.ts";
import { ROLES } from "../access/roles.ts";

interface Deps {
  PROJECTS: string[];
  projectsOf: Pick<ProjectVisibility["projectsOf"], "joined">;
  rolesOf: PermissionLists["rolesOf"];
}
interface Listed {
  participantId: string;
  memberType: string;
  role?: string | null;
  projectRoles?: Record<string, string>;
  projects?: string[];
}

/** AI 的六題設定 */
export const settingsOf = (ai: Person) => ({
  roleKey: ai.role_key,
  duties: ai.duties,
  style: ai.style,
  autonomy: ai.autonomy,
  mustConfirm: ai.must_confirm,
  handoff: ai.handoff,
});
export const isoOrNull = (ms: number | null) =>
  ms ? new Date(ms).toISOString() : null;

export function personViews({ PROJECTS, projectsOf, rolesOf }: Deps) {
  function aiFields(ai: Member, people: People) {
    const { role_key, role, cloud_conn, cloud_kind = "", cloud_url } = ai;
    const builtin = ROLES.find(
      (each) => each.key === role_key && each.role === role,
    );
    const owner = people.get(ai.owner_id ?? "");
    return {
      ...(builtin ? { builtinRoleEn: builtin.en.role } : {}),
      // 雲端 AI：☁️ 雲端／🏠 私人模型
      ...(cloud_conn
        ? { cloud: { private: !isOfficial(cloud_kind, cloud_url || "") } }
        : {}),
      ownerParticipantId: ai.owner_id,
      ownerName: owner?.name ?? null,
      ...(owner?.status === "disabled" ? { ownerDisabled: true } : {}), // 主人停用時這隻 AI 也不能用
    };
  }
  function identity(person: Member, people: People) {
    const { kind, name, status, is_admin } = person;
    const isHuman = kind === "human";
    const isDeleted = status === "deleted"; // 舊訊息仍顯示原本的名字
    return {
      participantId: person.id,
      name: isDeleted ? `${name}（已刪除）` : name,
      role: person.role,
      roleKey: person.role_key || null,
      avatar: person.avatar || null,
      avatarImg: person.avatar_v || null,
      shortCode: person.code,
      memberType: kind,
      projects: projectsOf.joined(person),
      ...(isDeleted ? { deleted: true } : {}),
      ...(isHuman && status === "disabled" ? { disabled: true } : {}),
      ...(isHuman && Number(is_admin) === 1 ? { isAdmin: true } : {}),
      ...(kind === "ai" ? aiFields(person, people) : {}),
    };
  }
  const publicView = (person: Member, people: People) => ({
    ...identity(person, people),
    projectRoles: rolesOf(person),
    duties: person.kind === "ai" ? person.duties : undefined,
    joinedAt: person.created_at,
    expiresAt: isoOrNull(person.token_expires_at),
    status: person.status,
    isOnline: isOnline(person),
  });
  /**
   * 查詢帶 ?project= 時，人的 role 換成那個專案的角色，沒設定是空字串。
   * 有管理權、但沒加入的管理員不算成員：名單、人數、團隊狀態、@所有人都不算
   */
  function forProject<Item extends Listed>(
    items: Item[],
    project: string | null,
    admins?: Set<string>,
  ) {
    if (!project || !PROJECTS.includes(project)) return items;
    const isHuman = ({ memberType }: Item) => memberType === "human";
    for (const item of items)
      if (isHuman(item) && item.projectRoles)
        item.role = item.projectRoles[project] || "";
    if (!admins?.size) return items;
    return items.filter(
      (item) =>
        !isHuman(item) ||
        !admins.has(item.participantId) ||
        item.projects?.includes(project),
    );
  }
  return { identity, publicView, forProject };
}
