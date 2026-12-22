import { workspaceAdminSql } from './access-policy.js';

export function registerWorkspaceProjects({ event, route, db, ApiError, invalid, readJson, requireHuman, requireReauth, isWorkspaceAdmin, canCreateWorkspace, secondarySelection,
  isPlatformAdmin, mustAdmin, workspaceOf, randId, nowIso, readProjectName, readVisibility, readColumns, readCode, createProject, notify }) {
  const workspaceUrl = '/api/workspaces';
  const missing = () => new ApiError(404, 'NOT_FOUND', '找不到工作區或申請');
  const alreadyDecided = () => new ApiError(409, 'REQUEST_DECIDED', '這筆申請已經處理');
  const settings = id => db.get('SELECT id, name, create_projects FROM workspaces WHERE id = ?', id);
  const keyOf = actor => actor.kind === 'ai' ? actor.owner_id : actor.id;
  const membership = (workspace, actor) => db.get('SELECT role FROM workspace_members WHERE workspace_id = ? AND participant_id = ?', workspace, keyOf(actor));
  const isMember = async (workspace, actor) => {
    if (workspace === 'default') return (actor.workspace_id || 'default') === 'default' && !actor.workspace_removed_at;
    const row = await membership(workspace, actor);
    return !!row && row.role !== 'removed';
  };

  async function select(actor, header, listOnly = false) {
    const home = workspaceOf(actor);
    const id = header || home;
    if (actor.kind === 'ai' && id !== home) throw missing();
    if (isPlatformAdmin(actor)) { // 平台管理員能進每個工作區，權限等同該區管理員；不會因此成為成員
      const row = id === 'default' ? { id } : /^[A-Za-z0-9_-]{1,80}$/.test(id) && await db.get(`SELECT w.id, m.display_name FROM workspaces w
        LEFT JOIN workspace_members m ON m.workspace_id = w.id AND m.participant_id = ? AND m.role <> 'removed' WHERE w.id = ?`, actor.id, id);
      if (!row) throw missing();
      return { ...actor, ...(row.display_name ? { name: row.display_name } : {}), selectedWorkspaceId: id, selectedWorkspaceRole: 'admin' };
    }
    if (id === 'default') {
      if (!await isMember(id, actor) && !listOnly) throw missing();
      return { ...actor, selectedWorkspaceId: 'default' };
    }
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw missing();
    const entry = await db.get(`SELECT w.id, m.role, m.display_name FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
      WHERE w.id = ? AND m.participant_id = ? AND m.role <> 'removed'`, id, keyOf(actor));
    if (!entry) throw missing();
    return { ...actor, ...(actor.kind === 'human' && entry.display_name ? { name: entry.display_name } : {}),
      selectedWorkspaceId: id, selectedWorkspaceRole: entry.role };
  }

  route('GET', workspaceUrl, async ({ me }) => {
    const memberships = secondarySelection ? await db.all(`SELECT w.id, w.name, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
      WHERE m.participant_id = ? AND w.id <> 'default' AND m.role <> 'removed' ORDER BY w.name, w.id`, keyOf(me)) : [];
    const home = await settings('default');
    const defaultMember = await isMember('default', { ...me, selectedWorkspaceId: undefined });
    const platform = isPlatformAdmin(me), defaultItem = role => ({ id: 'default', name: home?.name || '預設工作區', role });
    if (platform) {
      const joined = new Set(memberships.map(row => row.id));
      const others = secondarySelection ? await db.all("SELECT id, name FROM workspaces WHERE id <> 'default' ORDER BY name, id") : [];
      return { items: [{ ...defaultItem('admin'), ...(defaultMember ? {} : { joined: false }) },
        ...others.map(row => ({ ...row, role: 'admin', ...(joined.has(row.id) ? {} : { joined: false }) }))],
      currentWorkspaceId: workspaceOf(me), canCreate: await canCreateWorkspace(me) };
    }
    return { items: [...(defaultMember ? [defaultItem(Number(me.is_admin) === 1 ? 'admin' : 'member')] : []), ...memberships],
      currentWorkspaceId: workspaceOf(me), canCreate: await canCreateWorkspace(me) };
  });
  route('POST', workspaceUrl, async ({ me, req }) => {
    requireHuman(me);
    if (!isPlatformAdmin(me)) throw new ApiError(403, 'NOT_ADMIN', '只有平台管理員能建立工作區');
    const { name: raw } = await readJson(req), name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || [...name].length > 60 || /[\r\n]/.test(name)) throw invalid('工作區名稱須為 1～60 字');
    if (await db.get("SELECT 1 FROM workspaces WHERE LOWER(COALESCE(NULLIF(name, ''), '預設工作區')) = LOWER(?)", name)) {
      throw new ApiError(409, 'DUPLICATE_WORKSPACE', '同名的工作區已經有了，請換一個名稱');
    }
    await requireReauth(me);
    const id = randId('ws');
    await db.batch([
      ['INSERT INTO workspaces (id, name) VALUES (?,?)', [id, name]],
      ["INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?,?,'admin')", [id, me.id]],
    ]);
    return { __status: 201, id, name, role: 'admin' };
  });
  route('GET', workspaceUrl + '/:id/member-candidates', async ({ ctx, me, params }) => {
    if (workspaceOf(me) !== params.id || params.id === 'default') return { items: [] };
    await mustAdmin(ctx, me, '查看可加入的工作區成員');
    const items = await db.all(`SELECT p.id AS "participantId", p.name, p.kind AS "memberType", p.role
      FROM participants p
      WHERE p.status = 'active' AND p.kind = 'human'
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.participant_id = p.id AND m.role <> 'removed')
      ORDER BY p.name`, params.id);
    return { items };
  });
  route('POST', workspaceUrl + '/:id/members', async ({ ctx, me, params, req }) => {
    if (workspaceOf(me) !== params.id || params.id === 'default') throw missing();
    await mustAdmin(ctx, me, '加入工作區成員');
    const { participantId } = await readJson(req);
    const target = await db.get("SELECT id FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", String(participantId || ''));
    if (!target) throw missing();
    const existing = await db.get("SELECT 1 FROM workspace_members WHERE workspace_id = ? AND participant_id = ? AND role <> 'removed'", params.id, target.id);
    if (!existing) await db.batch([
      [`INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?,?,'member')
        ON CONFLICT (workspace_id, participant_id) DO UPDATE SET role = 'member' WHERE workspace_members.role = 'removed'`, [params.id, target.id]],
      event(me, 'workspace.member_add', target.id),
    ]);
    return { ok: true, participantId: target.id, role: 'member' };
  });

  const policies = ['members', 'approval', 'admins'];
  route('GET', '/api/workspace/settings', async ({ me }) => {
    const row = await settings(workspaceOf(me));
    return { createProjects: row?.create_projects || 'admins', canManage: isWorkspaceAdmin(me) };
  });
  route('PUT', '/api/workspace/settings', async ({ ctx, me, req }) => {
    await mustAdmin(ctx, me, '設定建案政策');
    const { createProjects } = await readJson(req);
    if (!policies.includes(createProjects)) throw invalid('建案政策必須是 members、approval 或 admins');
    const workspace = workspaceOf(me);
    await db.batch([
      ['UPDATE workspaces SET create_projects = ?, revision = revision + 1 WHERE id = ?', [createProjects, workspace]],
      ...((createProjects === 'approval') ? [] : [[`UPDATE project_creation_requests
        SET status = 'cancelled', decided_reason = '工作區政策已改變', decided_at = ?, decided_by = ?
        WHERE workspace_id = ? AND status = 'pending'`, [nowIso(), me.id, workspace]]]),
    ]);
    await notify(ctx, me);
    return { createProjects, canManage: true };
  });
  async function requireCreate(ctx, me) {
    requireHuman(me);
    if ((await settings(workspaceOf(me)))?.create_projects === 'members') return;
    await mustAdmin(ctx, me, '建立專案');
  }

  const path = '/api/project-creation-requests';
  const approvalPolicy = "(SELECT 1 FROM workspaces WHERE id = ? AND create_projects = 'approval')";
  function activeMember(workspace, id, admin = false) {
    if (admin) return workspaceAdminSql(workspace, id);
    if (workspace === 'default') return {
      sql: `EXISTS (SELECT 1 FROM participants WHERE id = ? AND workspace_id = 'default'
        AND kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL)`,
      args: [id],
    };
    return { sql: `EXISTS (SELECT 1 FROM workspace_members m JOIN participants p ON p.id = m.participant_id
      WHERE m.workspace_id = ? AND p.id = ? AND p.kind = 'human' AND p.status = 'active'
      AND m.role <> 'removed')`, args: [workspace, id] };
  }
  const requireReviewer = me => {
    requireHuman(me);
    if (!isWorkspaceAdmin(me)) throw new ApiError(403, 'NOT_ADMIN', '只有工作區管理員能審核建立專案申請');
  };
  const toPublic = row => ({ id: row.id, requestId: row.request_id, requesterId: row.requester_id, name: row.name, reason: row.reason,
    ...JSON.parse(row.spec), status: row.status, projectId: row.project_id, createdAt: row.created_at, decidedAt: row.decided_at,
    decidedBy: row.decided_by ?? row.decided_account_id, decidedReason: row.decided_reason });
  async function get(me, id) {
    requireHuman(me);
    const row = await db.get('SELECT * FROM project_creation_requests WHERE workspace_id = ? AND id = ?', workspaceOf(me), id);
    if (!row || (row.requester_id !== me.id && !isWorkspaceAdmin(me))) throw missing();
    return row;
  }
  route('GET', path, async ({ me, url }) => {
    requireHuman(me);
    const workspace = workspaceOf(me);
    const canReview = isWorkspaceAdmin(me);
    const query = url.searchParams, scope = query.get('scope'), state = query.get('state');
    if (scope !== null && scope !== 'mine' && scope !== 'review') throw invalid('scope 只能是 mine 或 review');
    if (state !== null && !['pending', 'approved', 'rejected', 'withdrawn', 'cancelled'].includes(state)) throw invalid('state 不是有效的申請狀態');
    if (scope === 'review' && !canReview) throw new ApiError(403, 'NOT_ADMIN', '只有工作區管理員能查看待審申請');
    const rawLimit = query.get('limit');
    const limit = rawLimit === null ? (scope === null ? 100 : 50) : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('limit 需為 1～100');
    let cursor;
    if (query.has('cursor')) {
      const raw = query.get('cursor');
      try {
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(raw)) throw new Error('cursor');
        cursor = JSON.parse(atob(raw.replace(/-/g, '+').replace(/_/g, '/')));
        if (!Array.isArray(cursor) || cursor.length !== 2 || typeof cursor[0] !== 'string'
          || !Number.isFinite(Date.parse(cursor[0])) || typeof cursor[1] !== 'string' || !/^pcr_[A-Za-z0-9_-]+$/.test(cursor[1])) throw new Error('cursor');
      } catch { throw invalid('cursor 請使用上一頁回傳的 nextCursor'); }
    }
    const review = scope === 'review', mine = scope === 'mine' || !canReview;
    const page = `SELECT r.* FROM project_creation_requests r WHERE r.workspace_id = ?
      ${mine ? 'AND r.requester_id = ?' : ''} ${state ? 'AND r.status = ?' : ''}
      ${review && state === 'pending' ? "AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = r.workspace_id AND w.create_projects = 'approval')" : ''}
      ${cursor ? 'AND (r.created_at < ? OR (r.created_at = ? AND r.id < ?))' : ''}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ?`;
    const args = [workspace, ...(mine ? [me.id] : []), ...(state ? [state] : []),
      ...(cursor ? [cursor[0], cursor[0], cursor[1]] : []), limit + 1];
    const rows = review ? await db.all(`WITH page AS (${page}), pending AS (
      SELECT COUNT(*) AS total FROM project_creation_requests r JOIN workspaces w ON w.id = r.workspace_id
      WHERE w.id = ? AND w.create_projects = 'approval' AND r.status = 'pending')
      SELECT page.*, pending.total FROM pending LEFT JOIN page ON 1 = 1 ORDER BY page.created_at DESC, page.id DESC`, ...args, workspace)
      : await db.all(page, ...args);
    const items = rows.filter(row => row.id).slice(0, limit), last = items.at(-1);
    const nextCursor = rows.length > limit
      ? btoa(JSON.stringify([last.created_at, last.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      : null;
    return { items: items.map(toPublic), canReview, nextCursor, ...(review ? { pendingTotal: Number(rows[0]?.total || 0) } : {}) };
  });
  route('GET', path + '/:id', async ({ me, params }) => toPublic(await get(me, params.id)));
  route('POST', path, async ({ ctx, me, req }) => {
    requireHuman(me);
    const workspace = workspaceOf(me), body = await readJson(req);
    if ((await settings(workspace))?.create_projects !== 'approval') throw new ApiError(409, 'CREATION_REQUESTS_CLOSED', '這個工作區目前不使用建案申請');
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!requestId || requestId.length > 128 || reason.length > 500) throw invalid('請提供申請識別碼，理由最多 500 字');
    const name = readProjectName(body.name), visibility = readVisibility(body.visibility ?? 'review', invalid);
    const spec = { visibility, ...(body.code ? { code: readCode(body.code, null) } : {}),
      ...(body.slug == null ? {} : { slug: String(body.slug).trim() }),
      ...(body.statuses === undefined ? {} : { statuses: readColumns(body.statuses, invalid) }) };
    const id = randId('pcr'), serialized = JSON.stringify(spec), member = activeMember(workspace, me.id);
    try {
      await db.batch([
        ['UPDATE workspaces SET revision = revision + 1 WHERE id = ?', [workspace]],
        [`INSERT INTO project_creation_requests (id, workspace_id, requester_id, request_id, name, reason, spec, created_at)
          SELECT ?,?,?,?,?,?,?,? WHERE EXISTS ${approvalPolicy} AND ${member.sql}
          ON CONFLICT (workspace_id, requester_id, request_id) DO NOTHING`, [id, workspace, me.id, requestId, name, reason, serialized, nowIso(), workspace, ...member.args]],
      ]);
    } catch (error) {
      if (error.code === '23505' || /unique constraint/i.test(error.message)) throw new ApiError(409, 'REQUEST_PENDING', '同名建案申請已在審核');
      throw error;
    }
    const result = await db.get('SELECT * FROM project_creation_requests WHERE workspace_id = ? AND requester_id = ? AND request_id = ?', workspace, me.id, requestId);
    if (!result) throw new ApiError(409, 'CREATION_REQUESTS_CLOSED', '這個工作區目前不接受建立專案申請');
    if (result.name !== name || result.reason !== reason || result.spec !== serialized) throw new ApiError(409, 'REQUEST_ID_REUSED', '同一 requestId 只能用於同一申請');
    if (result.id === id) await notify(ctx, me);
    return { __status: result.id === id ? 201 : 200, ...toPublic(result) };
  });
  route('POST', path + '/:id/approve', async ({ ctx, me, params }) => {
    requireReviewer(me);
    const row = await get(me, params.id);
    if (row.status === 'approved') return { ...toPublic(row), duplicate: true };
    if (row.status !== 'pending') throw alreadyDecided();
    const applicant = await db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", row.requester_id);
    if (!applicant) throw new ApiError(409, 'APPLICANT_GONE', '申請人已離開或停用');
    const creator = await select(applicant, row.workspace_id);
    const reviewer = activeMember(row.workspace_id, me.id, true), member = activeMember(row.workspace_id, applicant.id);
    try {
      await createProject(ctx, creator, { name: row.name, ...JSON.parse(row.spec) }, {
        reviewer: me, request: row,
        authority: { condition: `EXISTS ${approvalPolicy} AND ${reviewer.sql} AND ${member.sql}`,
          args: [row.workspace_id, ...reviewer.args, ...member.args] },
      });
    } catch (error) {
      if (error.status === 409 && await db.get('SELECT 1 WHERE ' + reviewer.sql, ...reviewer.args)) {
        const latest = await get(me, params.id);
        if (latest.status === 'approved') return { ...toPublic(latest), duplicate: true };
      }
      throw error;
    }
    await notify(ctx, me);
    return toPublic(await get(me, params.id));
  });
  async function decide(args, status) {
    const { ctx, me, params, req } = args;
    const row = await get(me, params.id);
    let reason = null;
    if (status === 'rejected') {
      requireReviewer(me);
      reason = (await readJson(req)).reason?.trim?.();
      if (!reason || reason.length > 500) throw invalid('拒絕原因須為 1～500 字');
    } else if (row.requester_id !== me.id) throw missing();
    const workspace = workspaceOf(me), authority = activeMember(workspace, me.id, status === 'rejected');
    const [, changed] = await db.batch([
      ['UPDATE workspaces SET revision = revision + 1 WHERE id = ?', [workspace]],
      [`UPDATE project_creation_requests SET status = ?, decided_by = ?, decided_reason = ?, decided_at = ?
        WHERE workspace_id = ? AND id = ? AND status = 'pending' AND ${authority.sql}`,
      [status, me.id, reason, nowIso(), workspace, row.id, ...authority.args]],
    ]);
    if (!changed) throw alreadyDecided();
    await notify(ctx, me);
    return toPublic(await get(me, row.id));
  }
  route('POST', path + '/:id/reject', args => decide(args, 'rejected'));
  route('POST', path + '/:id/withdraw', args => decide(args, 'withdrawn'));
  return { select, requireCreate, isMember };
}
