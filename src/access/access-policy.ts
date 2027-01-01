// 權限的唯一判斷規則。純函式：不讀資料庫、不看快取，只看授權列。
// 上層包含下層：平台管理員 ⊇ 工作區管理員 ⊇ 專案管理員，包括私人專案的內容。AI 不繼承主人的管理權。
import type { access_grants } from "../db/schema.ts";

const RANK: Record<string, number> = { viewer: 1, member: 2, admin: 3 };

export type Grant = Pick<
  typeof access_grants.$inferSelect,
  "resource_type" | "resource_id" | "role" | "expires_at"
>;
export interface Access {
  discover: boolean;
  read: boolean;
  write: boolean;
  manage: boolean;
}
export interface GrantedActor {
  kind: string;
  grants: Grant[];
  /** AI 才有：主人的授權 */
  ownerGrants: Grant[];
}
export interface PolicyProject {
  id: string;
  workspace: string;
  visibility: string;
}

/** 沒過期的授權裡最高的角色；沒有是 null */
export function roleOn(
  grants: Grant[],
  type: string,
  id: string,
  now = Date.now(),
) {
  let best: string | null = null;
  for (const grant of grants) {
    if (grant.resource_type !== type || grant.resource_id !== id) continue;
    if (grant.expires_at != null && Number(grant.expires_at) <= now) continue;
    if (!best || RANK[grant.role] > RANK[best]) best = grant.role;
  }
  return best;
}

export function projectAccess(
  actor: GrantedActor,
  { id, workspace, visibility }: PolicyProject,
): Access {
  const { kind, grants } = actor;
  const isAdmin =
    kind === "human" &&
    (roleOn(grants, "platform", "*") === "admin" ||
      roleOn(grants, "workspace", workspace) === "admin");
  if (isAdmin) return { discover: true, read: true, write: true, manage: true };
  const none = { discover: false, read: false, write: false, manage: false };
  if (!roleOn(grants, "workspace", workspace)) return none;
  const isPublic = visibility !== "private";
  const direct = roleOn(grants, "project", id);
  if (kind === "ai") {
    // 只能用自己被加入的專案，而且不超過主人在該專案的直接資格
    const owner = roleOn(actor.ownerGrants, "project", id);
    if (!direct || !owner) return { ...none, discover: isPublic };
    const write = RANK[owner] >= RANK.member;
    return { discover: true, read: true, write, manage: false };
  }
  return {
    discover: isPublic || !!direct,
    read: !!direct,
    write: !!direct && direct !== "viewer",
    manage: direct === "admin",
  };
}
