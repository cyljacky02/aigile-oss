// 權限的唯一判斷規則。純函式：不讀資料庫、不看快取，只看授權列。
// 上層包含下層：平台管理員 ⊇ 工作區管理員 ⊇ 專案管理員，包括私人專案的內容。AI 不繼承主人的管理權。
const RANK = { viewer: 1, member: 2, admin: 3 };
export const NO_ACCESS = Object.freeze({ discover: false, read: false, write: false, manage: false, via: null });

export function roleOn(grants, type, id, now = Date.now()) {
  let best = null;
  for (const grant of grants) {
    if (grant.resource_type !== type || grant.resource_id !== id) continue;
    if (grant.expires_at != null && Number(grant.expires_at) <= now) continue;
    if (!best || RANK[grant.role] > RANK[best]) best = grant.role;
  }
  return best;
}

// actor：{ kind, grants, ownerGrants }；project：{ id, workspace, visibility }
export function projectAccess(actor, project, now = Date.now()) {
  const role = (grants, type, id) => roleOn(grants, type, id, now);
  if (actor.kind === 'human') {
    const via = role(actor.grants, 'platform', '*') === 'admin' ? 'platform' : role(actor.grants, 'workspace', project.workspace) === 'admin' ? 'workspace' : null;
    if (via) return { discover: true, read: true, write: true, manage: true, via };
  }
  if (!role(actor.grants, 'workspace', project.workspace)) return NO_ACCESS;
  const direct = role(actor.grants, 'project', project.id);
  if (actor.kind === 'ai') {
    // 只能用自己被加入的專案，而且不超過主人在該專案的直接資格
    const owner = role(actor.ownerGrants || [], 'project', project.id);
    if (!direct || !owner) return { ...NO_ACCESS, discover: project.visibility !== 'private' };
    return { discover: true, read: true, write: RANK[owner] >= RANK.member, manage: false, via: 'project' };
  }
  return { discover: project.visibility !== 'private' || !!direct, read: !!direct, write: !!direct && direct !== 'viewer',
    manage: direct === 'admin', via: direct ? 'project' : null };
}

// 寫入交易裡重查「這個人現在還是這個工作區的管理員」。所有工作區管理寫入共用同一段條件
export function workspaceAdminSql(workspace, id) {
  const platform = "SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active' AND platform_role = 'admin'";
  return workspace === 'default'
    ? { sql: `(EXISTS (${platform}) OR EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'
        AND workspace_id = 'default' AND workspace_removed_at IS NULL AND is_admin = 1))`, args: [id, id] }
    : { sql: `(EXISTS (${platform}) OR EXISTS (SELECT 1 FROM workspace_members m JOIN participants p ON p.id = m.participant_id
        WHERE m.workspace_id = ? AND p.id = ? AND p.kind = 'human' AND p.status = 'active' AND m.role = 'admin'))`, args: [id, workspace, id] };
}
