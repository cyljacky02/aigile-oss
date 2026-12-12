// Only server-side references and bounded state changes belong in audit history.
// Never copy a request, response, tool arguments or an exception message here.
function change(value) {
  if (!value) return null;
  const out = {};
  if (typeof value.cardId === 'string' && /^[A-Za-z0-9]{1,20}-\d+$/.test(value.cardId)) out.cardId = value.cardId;
  if (Number.isSafeInteger(value.version)) out.version = value.version;
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (['Observer', 'Assistant', 'Coordinator', 'Manager', 'Custom'].includes(value.preset)) out.preset = value.preset;
  return Object.keys(out).length ? out : null;
}

export async function recordSecretaryActivity(db, event, changes = []) {
  const { workspaceId, ownerId, agentId, executorId = agentId, action, result, project = null } = event;
  const detail = {
    owner: ownerId, result,
    basis: event.basis ?? 'delegation', approval: event.approval ?? 'not_required',
    source: event.source ?? 'unknown', before: change(event.before), after: change(event.after),
  };
  return db.batch([...changes, [`INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
    VALUES (?,?,?,?,?,?,?)`, [workspaceId, project, executorId, 'secretary.' + action, agentId, JSON.stringify(detail), new Date().toISOString()]]]);
}

function entry(row) {
  const d = JSON.parse(row.detail);
  return { id: row.seq, at: row.at, action: row.action, project: row.project, ownerId: d.owner,
    agentId: row.target_id, executorId: row.actor_id, source: d.source ?? 'unknown',
    basis: d.basis ?? 'consent', approval: d.approval ?? 'unknown', result: d.result,
    before: change(d.before), after: change(d.after) };
}

export function registerSecretaryActivity({ db, route, workspaceOf, requireHuman, requireAdmin, ApiError }) {
  const url = '/api/my-ais/:id/secretary/activity';
  route('GET', url, async ({ me, ctx, params, url }) => {
    requireHuman(me);
    const workspace = workspaceOf(me);
    const agent = await db.get('SELECT owner_id FROM participants WHERE id = ? AND workspace_id = ? AND is_external = 1', params.id, workspace);
    if (!agent) throw new ApiError(404, 'NOT_FOUND', '找不到此 AI');
    const mine = agent.owner_id === me.id;
    if (!mine) await requireAdmin(ctx, me, '查看管理稽核');
    const membership = new Set(me.projects.split(','));
    const visible = (await db.all('SELECT id, visibility FROM projects WHERE workspace_id = ? AND deleted_at IS NULL', workspace))
      .filter(p => membership.has(p.id) || (!mine && p.visibility !== 'private')).map(p => p.id);
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 50));
    const before = Number(url.searchParams.get('before'));
    const rows = await db.all(`SELECT * FROM audit_log WHERE workspace_id = ? AND target_id = ?
      AND (action LIKE 'secretary.%' OR action LIKE 'chatgpt.%') AND json_extract(detail, '$.owner') = ?
      AND (project IS NULL OR project IN (SELECT value FROM json_each(?)))
      AND seq < ? ORDER BY seq DESC LIMIT ?`, workspace, params.id, agent.owner_id, JSON.stringify(visible),
    Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, limit + 1);
    const items = rows.slice(0, limit).map(entry);
    return { items, nextBefore: rows.length > limit ? items.at(-1).id : null, mine };
  });
}
