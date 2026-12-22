// 權限的唯一判斷規則。純函式：不讀資料庫、不看快取，只看授權列。
// current＝現行規則；hierarchy＝上層管理員自動擁有下層的全部權限（提案，還沒啟用）。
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
export function projectAccess(actor, project, { mode = 'current', now = Date.now() } = {}) {
  const role = (grants, type, id) => roleOn(grants, type, id, now);
  if (!role(actor.grants, 'workspace', project.workspace)) {
    if (mode !== 'hierarchy' || actor.kind !== 'human' || !role(actor.grants, 'platform', '*')) return NO_ACCESS;
  }
  const direct = role(actor.grants, 'project', project.id);
  if (actor.kind === 'ai') {
    // AI 不繼承主人的管理權：只能用自己被加入的專案，而且不超過主人在該專案的直接資格
    const owner = role(actor.ownerGrants || [], 'project', project.id);
    if (!direct || !owner) return { ...NO_ACCESS, discover: project.visibility !== 'private' };
    return { discover: true, read: true, write: RANK[owner] >= RANK.member, manage: false, via: 'project' };
  }
  const over = role(actor.grants, 'platform', '*') === 'admin' && (mode === 'hierarchy' || project.workspace === 'default') ? 'platform'
    : role(actor.grants, 'workspace', project.workspace) === 'admin' ? 'workspace' : null;
  if (over && mode === 'hierarchy') return { discover: true, read: true, write: true, manage: true, via: over };
  const discover = project.visibility !== 'private' || !!direct;
  return {
    discover, read: !!direct, write: !!direct && direct !== 'viewer',
    manage: discover && direct !== 'viewer' && (!!over || direct === 'admin'),
    via: direct ? 'project' : over,
  };
}
