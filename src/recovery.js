import { workspaceAdminSql } from './access-policy.js';
// Recovery and append-only management events within the caller's workspace.
// Adapted from the governance behaviour in cyljacky02/aigile-oss (MIT).
const DAY = 86_400_000;
const DEFAULT_DAYS = 30;

export function registerRecovery({ route, db, ApiError, invalid, readJson, requireHuman, requireAdmin, isAdmin, assertWritable,
  requireReauth, projectAccess, canSeeMessage, serializeMessage, workspaceOf, randId, nowIso, refresh, notify,
  adminRecoveryNotice, expireRecoveryFiles }) {
  const missing = () => new ApiError(404, 'NOT_FOUND', '找不到這筆資料');
  const changed = () => new ApiError(409, 'RECOVERY_CHANGED', '資料已變更，請重新讀取後再試');
  const expired = () => new ApiError(409, 'RECOVERY_EXPIRED', '已超過復原期限');
  const denied = () => new ApiError(403, 'NOT_ADMIN', '沒有管理這筆資料的權限');
  const protectedMessage = "NOT EXISTS (SELECT 1 FROM approvals a WHERE a.message_id = messages.id) AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.message_id = messages.reply_to) AND NOT EXISTS (SELECT 1 FROM decision_resolutions d WHERE d.message_id = messages.id) AND NOT EXISTS (SELECT 1 FROM card_reviews r WHERE r.message_id = messages.id)";
  const cannotDelete = () => new ApiError(409, 'PROTECTED_EVIDENCE', '流程、發布或審查證據需要保留');
  async function defaultDays() {
    const row = await db.get("SELECT value FROM app_settings WHERE key = 'recovery_days'");
    return row ? Number(row.value) : DEFAULT_DAYS;
  }
  function validDays(value) {
    if (!Number.isInteger(value) || value < 0 || value > 365) throw invalid('復原期需為 0～365 天');
    return value;
  }
  async function policyFor(workspace) {
    const row = await db.get(`SELECT COALESCE(w.recovery_days_override, NULLIF(w.recovery_days, 30)) AS override,
      w.delete_own_messages AS own, COALESCE(s.value, '30') AS platform
      FROM workspaces w LEFT JOIN app_settings s ON s.key = 'recovery_days' WHERE w.id = ?`, workspace);
    const defaultRecoveryDays = Number(row?.platform ?? DEFAULT_DAYS);
    const workspaceRecoveryDays = row?.override ?? null;
    return { recoveryDays: workspaceRecoveryDays ?? defaultRecoveryDays,
      defaultRecoveryDays, workspaceRecoveryDays, deleteOwnMessages: row?.own ?? 'members' };
  }
  async function timing(ws) {
    const { recoveryDays: days } = await policyFor(ws), at = nowIso();
    return { at, days, purgeAt: new Date(Date.parse(at) + days * DAY).toISOString() };
  }
  const event = (me, action, targetId, project = null, detail = {}, at = nowIso(), workspace = workspaceOf(me)) => [
    'INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES (?,?,?,?,?,?,?)',
    [workspace, project, me?.id ?? null, action, targetId, JSON.stringify(detail), at],
  ];
  async function together(workspace, statements) {
    try {
      return await db.batch([['UPDATE workspaces SET revision = revision + 1 WHERE id = ?', [workspace]], ...statements]);
    } catch (error) {
      if (error.code === '23502' || error.code === '40P01' || /NOT NULL constraint failed/i.test(error.message)) throw changed();
      throw error;
    }
  }
  const assertEvent = (condition, args, row) => {
    const [, [ws, project, actor, action, target, detail, at]] = row;
    return [`INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
      VALUES (?, ?, ?, CASE WHEN ${condition} THEN ? ELSE NULL END, ?, ?, ?)`, [ws, project, actor, ...args, action, target, detail, at]];
  };
  async function adminWrite(me, audit, statements, { platform = false, condition = '1 = 1', args = [] } = {}) {
    const workspace = platform ? 'default' : workspaceOf(me);
    let authority, actor;
    if (platform) {
      authority = "EXISTS (SELECT 1 FROM participants WHERE id = ? AND kind = 'human' AND status = 'active' AND platform_role = 'admin')";
      actor = [me.id];
    } else if (workspace === 'default') {
      authority = `EXISTS (SELECT 1 FROM participants p WHERE p.id = ? AND p.kind = 'human' AND p.status = 'active'
        AND p.workspace_removed_at IS NULL AND (p.platform_role = 'admin' OR p.is_admin = 1 OR
          (NOT EXISTS (SELECT 1 FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL AND is_admin = 1)
            AND p.id = (SELECT id FROM participants WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL
              ORDER BY created_at, id LIMIT 1))))`;
      actor = [me.id];
    } else {
      const check = workspaceAdminSql(workspace, me.id);
      authority = check.sql;
      actor = check.args;
    }
    try {
      return await together(workspace, [assertEvent(`${authority} AND (${condition})`, [...actor, ...args], audit), ...statements]);
    } catch (error) {
      if (error.code === 'RECOVERY_CHANGED' && !await db.get(`SELECT 1 WHERE ${authority}`, ...actor)) throw denied();
      throw error;
    }
  }
  async function visible(me, id) {
    const row = await db.get('SELECT * FROM messages WHERE id = ?', id);
    if (!row || !(await canSeeMessage(me, row))) throw missing();
    return row;
  }
  const acknowledge = (clause, args, at) => [
    `UPDATE notifications SET status = 'acked', acked_at = ? WHERE status = 'pending'
      AND message_id IN (SELECT id FROM messages WHERE ${clause})`, [at, ...args],
  ];
  function purgeMessages(workspace, at, clause, args, auditEach = true) {
    const due = `workspace_id = ? AND deleted_at IS NOT NULL AND purge_at <= ? AND purged_at IS NULL AND (${clause})`;
    const values = [workspace, at, ...args];
    return [
      ...(auditEach ? [[`INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
        SELECT workspace_id, project, NULL, 'message.purge', id, '{}', ? FROM messages WHERE ${due}`, [at, ...values]]] : []),
      [`UPDATE files SET expires_at = ? WHERE workspace_id = ? AND deleted_at IS NULL AND expires_at > ?
        AND EXISTS (SELECT 1 FROM messages WHERE ${due} AND (messages.id = files.message_id OR messages.file_id = files.id))
        AND NOT EXISTS (SELECT 1 FROM messages WHERE workspace_id = ? AND deleted_at IS NULL AND file_id = files.id)`,
      [Date.parse(at), workspace, Date.parse(at), ...values, workspace]],
      [`UPDATE messages SET text = '', doc_ids = NULL, purged_at = ? WHERE ${due}`, [at, ...values]],
    ];
  }
  const canRestore = row => row.deleted_at && !row.purged_at && row.purge_at > nowIso();
  async function messagePermissions(ctx, me, row) {
    if (me.kind !== 'human') return { canDelete: false, canRestore: false };
    try { await assertWritable(me, row.project); }
    catch (error) {
      if (error.status === 403 || error.status === 404) return { canDelete: false, canRestore: false };
      throw error;
    }
    const admin = await isAdmin(ctx, me);
    const author = row.author_id === me.id;
    const policy = await policyFor(workspaceOf(me));
    return { canDelete: !row.deleted_at && (admin || (author && policy.deleteOwnMessages === 'members'))
      && !!await db.get(`SELECT 1 FROM messages WHERE id = ? AND ${protectedMessage}`, row.id),
    canRestore: !!canRestore(row) && (admin || (author && row.deleted_by === me.id)) };
  }

  route('GET', '/api/workspace/delete-policy', async ({ ctx, me }) => {
    await requireAdmin(ctx, me, '查看復原政策');
    return policyFor(workspaceOf(me));
  });
  route('PUT', '/api/workspace/delete-policy', async ({ ctx, me, req }) => {
    await requireAdmin(ctx, me, '修改復原政策');
    await requireReauth(me);
    const body = await readJson(req), workspace = workspaceOf(me);
    const hasDays = Object.hasOwn(body, 'recoveryDays'), { recoveryDays, deleteOwnMessages } = body;
    if (!hasDays && deleteOwnMessages === undefined) throw invalid('請指定復原期或訊息刪除權限');
    if (hasDays && recoveryDays !== null) validDays(recoveryDays);
    if (deleteOwnMessages !== undefined && !['admins', 'members'].includes(deleteOwnMessages)) throw invalid('刪除權限需為 admins 或 members');
    await adminWrite(me, event(me, 'workspace.recovery_policy', workspace, null, { recoveryDays, deleteOwnMessages }), [
      ...(hasDays ? [['UPDATE workspaces SET recovery_days = 30, recovery_days_override = ? WHERE id = ?', [recoveryDays, workspace]]] : []),
      ...(deleteOwnMessages === undefined ? [] : [['UPDATE workspaces SET delete_own_messages = ? WHERE id = ?', [deleteOwnMessages, workspace]]]),
    ]);
    return policyFor(workspace);
  });

  route('GET', '/api/audit-log', async ({ ctx, me, url }) => {
    await requireAdmin(ctx, me, '查看管理稽核');
    const project = url.searchParams.get('project'), action = url.searchParams.get('action'), before = url.searchParams.get('before');
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 50));
    const where = ['workspace_id = ?'], args = [workspaceOf(me)];
    const allowed = (await db.all('SELECT id FROM projects WHERE workspace_id = ?', workspaceOf(me))).map(row => row.id); // 只有管理員走得到這裡
    if (project && !allowed.includes(project)) throw missing();
    where.push('(project IS NULL OR project IN (SELECT value FROM json_each(?)))');
    args.push(JSON.stringify(allowed));
    if (project) { where.push('project = ?'); args.push(project); }
    if (action) { where.push('action = ?'); args.push(action); }
    const actor = url.searchParams.get('actorId');
    if (actor) { where.push('actor_id = ?'); args.push(actor); }
    for (const [param, clause] of [['from', 'at >= ?'], ['until', 'at < ?']]) {
      const value = url.searchParams.get(param);
      if (!value) continue;
      const time = Date.parse(value);
      if (!Number.isFinite(time)) throw invalid('稽核查詢的日期格式錯誤');
      where.push(clause); args.push(new Date(time).toISOString());
    }
    if (before && /^\d+$/.test(before)) { where.push('seq < ?'); args.push(Number(before)); }
    const rows = await db.all(`SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`, ...args, limit + 1);
    const items = rows.slice(0, limit).map(row => ({ id: row.seq, action: row.action, actorId: row.actor_id, project: row.project,
      targetId: row.target_id, at: row.at, detail: JSON.parse(row.detail) }));
    return { items, nextBefore: rows.length > limit ? items.at(-1).id : null };
  });
  route('DELETE', '/api/messages/:id', async ({ ctx, me, params }) => {
    requireHuman(me);
    const row = await visible(me, params.id), workspace = workspaceOf(me);
    if (row.deleted_at) throw new ApiError(410, 'MESSAGE_DELETED', '這則訊息已刪除');
    await assertWritable(me, row.project);
    const policy = await policyFor(workspace);
    if (!(await isAdmin(ctx, me)) && (row.author_id !== me.id || policy.deleteOwnMessages === 'admins')) throw denied();
    if (!(await db.get(`SELECT 1 FROM messages WHERE id = ? AND ${protectedMessage}`, row.id))) throw cannotDelete();
    const { at, days, purgeAt } = await timing(workspace);
    const clause = 'id = ? AND deleted_at IS NULL';
    await together(workspace, [
      assertEvent(`EXISTS (SELECT 1 FROM messages WHERE ${clause} AND ${protectedMessage})`, [row.id], event(me, 'message.delete', row.id, row.project, { days }, at)),
      [`UPDATE messages SET deleted_at = ?, deleted_by = ?, purge_at = ?, clear_id = NULL WHERE ${clause}`, [at, me.id, purgeAt, row.id]],
      acknowledge('id = ?', [row.id], at),
      ...(days === 0 ? purgeMessages(workspace, at, 'id = ?', [row.id]) : []),
    ]);
    refresh();
    if (days === 0) await expireRecoveryFiles(workspace, 'id', row.id);
    await notify(ctx, row, 'message_deleted');
    const saved = await visible(me, row.id);
    return { ok: true, message: { ...await serializeMessage(ctx, saved), ...await messagePermissions(ctx, me, saved) } };
  });
  route('POST', '/api/messages/:id/restore', async ({ ctx, me, params }) => {
    requireHuman(me);
    const row = await visible(me, params.id), workspace = workspaceOf(me);
    await assertWritable(me, row.project);
    if (!(await isAdmin(ctx, me)) && (row.author_id !== me.id || row.deleted_by !== me.id)) throw denied();
    if (!canRestore(row)) throw row.deleted_at ? expired() : changed();
    const at = nowIso(), where = 'id = ? AND deleted_at = ? AND purge_at > ? AND purged_at IS NULL';
    const values = [row.id, row.deleted_at, at];
    await together(workspace, [
      assertEvent(`EXISTS (SELECT 1 FROM messages WHERE ${where})`, values, event(me, 'message.restore', row.id, row.project, {}, at)),
      [`UPDATE messages SET deleted_at = NULL, deleted_by = NULL, purge_at = NULL, clear_id = NULL WHERE ${where}`, values],
    ]);
    refresh();
    await notify(ctx, row, 'message_restored');
    const saved = await visible(me, row.id);
    return { ok: true, message: { ...await serializeMessage(ctx, saved), ...await messagePermissions(ctx, me, saved) } };
  });

  async function clearInfo(ctx, me, id) {
    await requireAdmin(ctx, me, '清空專案訊息');
    const project = await projectAccess(ctx, me, id);
    const counts = await db.get(`SELECT COUNT(*) AS messages, SUM(CASE WHEN file_id IS NULL THEN 0 ELSE 1 END) AS files
      FROM messages WHERE workspace_id = ? AND project = ? AND deleted_at IS NULL AND ${protectedMessage}`, workspaceOf(me), id);
    const { days, purgeAt } = await timing(workspaceOf(me));
    return { projectId: id, name: project.name, counts: { messages: Number(counts.messages), files: Number(counts.files) },
      recoveryDays: days, purgeAt, canClear: true };
  }
  const clearPath = '/api/projects/:id/messages/clear';
  route('GET', clearPath + '-preview', ({ ctx, me, params }) => clearInfo(ctx, me, params.id));
  route('POST', clearPath, async ({ ctx, me, req, params }) => {
    const info = await clearInfo(ctx, me, params.id);
    await requireReauth(me);
    const { confirmName } = await readJson(req);
    if (typeof confirmName !== 'string' || confirmName.trim() !== info.name) throw invalid('請輸入專案名稱確認');
    const clearId = randId('clear'), at = nowIso(), workspace = workspaceOf(me);
    const [, , count] = await adminWrite(me, event(me, 'message.clear', clearId, params.id), [
      [`UPDATE messages SET deleted_at = ?, deleted_by = ?, purge_at = ?, clear_id = ?
        WHERE workspace_id = ? AND project = ? AND deleted_at IS NULL AND ${protectedMessage}`, [at, me.id, info.purgeAt, clearId, workspace, params.id]],
      acknowledge('clear_id = ?', [clearId], at),
      await adminRecoveryNotice(me, params.id, 'project_messages_cleared', at),
      ...(info.recoveryDays === 0 ? purgeMessages(workspace, at, 'clear_id = ?', [clearId]) : []),
    ], { condition: 'EXISTS (SELECT 1 FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL)', args: [params.id, workspace] });
    refresh();
    if (info.recoveryDays === 0) await expireRecoveryFiles(workspace, 'clear_id', clearId);
    await notify(ctx, { project: params.id, id: clearId }, 'messages_cleared');
    return { ok: true, clearId, ...info, messages: Number(count) };
  });
  route('GET', '/api/message-clears', async ({ ctx, me, url }) => {
    await requireAdmin(ctx, me, '查詢清空記錄');
    const project = url.searchParams.get('project');
    if (project) await projectAccess(ctx, me, project);
    const rows = await db.all(`SELECT m.clear_id, m.project, p.name, MIN(m.deleted_at) AS cleared_at, MIN(m.purge_at) AS purge_at, COUNT(*) AS n
      FROM messages m JOIN projects p ON p.id = m.project WHERE p.workspace_id = ? AND p.deleted_at IS NULL
      AND m.clear_id IS NOT NULL AND m.purge_at > ? AND m.purged_at IS NULL
      ${project ? 'AND m.project = ?' : ''} GROUP BY m.clear_id, m.project, p.name, p.visibility
      ORDER BY cleared_at DESC LIMIT 50`, workspaceOf(me), nowIso(), ...(project ? [project] : []));
    const items = [];
    for (const row of rows) {
      try { await projectAccess(ctx, me, row.project); }
      catch (error) { if (error.status === 403 || error.status === 404) continue; throw error; }
      items.push({ clearId: row.clear_id, projectId: row.project, name: row.name, canRestore: true,
        clearedAt: row.cleared_at, purgeAt: row.purge_at, messages: Number(row.n) });
    }
    return { items };
  });
  route('POST', '/api/message-clears/:id/restore', async ({ ctx, me, params }) => {
    await requireAdmin(ctx, me, '復原清空訊息');
    const hit = await db.get('SELECT project, MIN(purge_at) AS purge_at FROM messages WHERE clear_id = ? GROUP BY project', params.id);
    if (!hit) throw missing();
    await projectAccess(ctx, me, hit.project);
    const at = nowIso(), workspace = workspaceOf(me);
    if (hit.purge_at <= at) throw expired();
    const cond = 'clear_id = ? AND project = ? AND purge_at > ? AND purged_at IS NULL';
    const values = [params.id, hit.project, at];
    const [, , restored] = await adminWrite(me, event(me, 'message.clear_restore', params.id, hit.project), [
      [`UPDATE messages SET deleted_at = NULL, deleted_by = NULL, purge_at = NULL, clear_id = NULL WHERE ${cond}`, values],
    ], { condition: `EXISTS (SELECT 1 FROM messages WHERE ${cond})`, args: values });
    refresh();
    await notify(ctx, { project: hit.project, id: params.id }, 'messages_restored');
    return { ok: true, clearId: params.id, projectId: hit.project, restored: Number(restored) };
  });

  async function expireMessages(includeSecondary, withWorkspaceWrite) {
    // Preserve anchors, idempotency keys and linked evidence. Each maintenance call has a fixed bound.
    const at = nowIso();
    const rows = await db.all(`SELECT id, workspace_id FROM messages WHERE deleted_at IS NOT NULL AND purge_at <= ?
      AND purged_at IS NULL ${includeSecondary ? '' : "AND workspace_id = 'default'"} ORDER BY purge_at, id LIMIT 50`, at);
    let count = 0;
    for (const row of rows) {
      const changes = await withWorkspaceWrite(row.workspace_id,
        () => together(row.workspace_id, purgeMessages(row.workspace_id, at, 'id = ?', [row.id])));
      count += changes.at(-1);
    }
    return count;
  }

  return { together, timing, event, assertEvent, adminWrite, expireMessages, purgeMessages, messagePermissions, defaultDays, validDays };
}
