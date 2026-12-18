import { NOTE } from './cards.js';

const states = ['tracking', 'anomaly', 'pending_approval', 'no_response', 'failed', 'rule', 'completed', 'stopped'];
// Shared task progress of one reminder, and the execution surface a client hint suggests.
const tasks = ['pending', 'in_progress', 'awaiting_owner', 'completed', 'failed'];
const surfaces = ['work', 'dot', 'unknown'];
const scope = 'workspace_id = ? AND agent_id = ? AND owner_id = ?';
const keys = e => [e.workspaceId, e.agentId, e.ownerId];

// The empty work ID is the owner's pause switch. A stop is terminal: a late
// result can be audited but cannot re-open the work or move it to a new project.
export async function secretaryRunning(db, identity) {
  if (await db.get(`SELECT 1 FROM secretary_work WHERE ${scope} AND work_id = '' AND state = 'paused'`, ...keys(identity))) return false;
  return secretaryWorkOpen(db, identity);
}

// The work item, when named, is neither completed nor stopped, whatever the pause switch says.
export async function secretaryWorkOpen(db, identity) {
  const { project, workId } = identity;
  return workId === undefined || !!(workId && await db.get(`SELECT 1 FROM secretary_work WHERE ${scope}
    AND work_id = ? AND project = ? AND state NOT IN ('completed','stopped')`, ...keys(identity), workId, project));
}

// Only server-side references and bounded state changes belong in audit history.
// Never copy a request, response, tool arguments or an exception message here.
function change(value) {
  if (!value) return null;
  const out = {};
  if (typeof value.cardId === 'string' && /^[A-Za-z0-9]{1,20}-\d+$/.test(value.cardId)) out.cardId = value.cardId;
  if (typeof value.projectId === 'string' && /^prj_[A-Za-z0-9]{1,40}$/.test(value.projectId)) out.projectId = value.projectId;
  if (typeof value.creationRequestId === 'string' && /^pcr_[A-Za-z0-9]{1,40}$/.test(value.creationRequestId)) out.creationRequestId = value.creationRequestId;
  if (Number.isSafeInteger(value.version)) out.version = value.version;
  if (Number.isSafeInteger(value.revision)) out.revision = value.revision;
  if (typeof value.enabled === 'boolean') out.enabled = value.enabled;
  if (states.includes(value.state)) out.state = value.state;
  if (tasks.includes(value.task)) out.task = value.task;
  if (['Observer', 'Assistant', 'Coordinator', 'Manager', 'Custom'].includes(value.preset)) out.preset = value.preset;
  if (Array.isArray(value.memberIds) && value.memberIds.length <= 20 && value.memberIds.every(id => typeof id === 'string' && /^p_[A-Za-z0-9]{1,40}$/.test(id))) {
    out.memberIds = value.memberIds;
  }
  return Object.keys(out).length ? out : null;
}

export async function recordSecretaryActivity(db, event, changes = []) {
  const { workspaceId, ownerId, agentId, executorId = agentId, action, result, project = null } = event;
  const at = new Date().toISOString();
  const { state, workId, basis = 'delegation', approval = 'not_required', source = 'unknown', surface } = event;
  if (!/^[a-z][a-z._]{0,48}$/.test(action) || !['allowed', 'refused', 'failed', 'retry', 'backup', 'duplicate'].includes(result)
    || !['interactive', 'background', 'unknown'].includes(source) || !['owner', 'delegation', 'rule', 'consent'].includes(basis)
    || (surface !== undefined && !surfaces.includes(surface))
    || !['not_required', 'pending', 'approved', 'refused', 'expired', 'unknown'].includes(approval)) throw new TypeError('Invalid secretary event');
  const detail = {
    owner: ownerId, result,
    basis, approval, source, ...(surface ? { surface } : {}), before: change(event.before), after: change(event.after),
  };
  // A bounded reason code, such as why a backup took over or was refused.
  if (event.reason != null) {
    if (typeof event.reason !== 'string' || !/^[a-z][a-z_]{0,39}$/.test(event.reason)) throw new TypeError('Invalid activity reason');
    detail.reason = event.reason;
  }
  for (const key of ['workId', 'basisId', 'approvalId']) {
    if (event[key] == null) continue;
    if (typeof event[key] !== 'string' || !/^[\w-]{1,96}$/.test(event[key])) throw new TypeError('Invalid activity reference');
    detail[key] = event[key];
  }
  const batch = [...changes];
  if (state) {
    if (!states.includes(state) || !workId || !project) throw new TypeError('Invalid work state');
    batch.push([`INSERT INTO secretary_work (workspace_id, agent_id, owner_id, work_id, project, card_uid, card_number, state, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id, agent_id, owner_id, work_id) DO UPDATE SET
        state = excluded.state, updated_at = excluded.updated_at WHERE secretary_work.project = excluded.project
        AND secretary_work.state NOT IN ('completed','stopped')`,
    [...keys(event), workId, project, event.cardUid ?? null, detail.after?.cardId ?? null, state, at]]);
  }
  return db.batch([...batch, [`INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at)
    VALUES (?,?,?,?,?,?,?)`, [workspaceId, project, executorId, 'secretary.' + action, agentId, JSON.stringify(detail), at]]]);
}

function entry(row) {
  const d = JSON.parse(row.detail);
  return { id: row.seq, at: row.at, action: row.action, project: row.project, ownerId: d.owner,
    agentId: row.target_id, executorId: row.actor_id, source: d.source ?? 'unknown', surface: d.surface ?? null,
    basis: d.basis ?? 'consent', approval: d.approval ?? 'unknown', result: d.result,
    workId: d.workId, approvalId: d.approvalId, basisId: d.basisId, before: change(d.before), after: change(d.after),
    ...(d.reason ? { reason: d.reason } : {}) };
}

export function registerSecretaryActivity({ db, route, workspaceOf, requireHuman, requireAdmin, ApiError, myAi, canSecretary, seqOfCardId, pubNo, readJson, randId }) {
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
    const result = url.searchParams.get('result');
    const filters = [], values = [];
    if (Number.isSafeInteger(before) && before > 0) { filters.push('AND seq < ?'); values.push(before); }
    if (result) { filters.push("AND json_extract(detail, '$.result') = ?"); values.push(result); }
    const rows = await db.all(`SELECT * FROM audit_log WHERE workspace_id = ? AND target_id = ?
      AND (action LIKE 'secretary.%' OR action LIKE 'chatgpt.%') AND json_extract(detail, '$.owner') = ?
      AND (project IS NULL OR project IN (SELECT value FROM json_each(?)))
      ${filters.join(' ')} ORDER BY seq DESC LIMIT ?`, workspace, params.id, agent.owner_id, JSON.stringify(visible), ...values, limit + 1);
    const items = rows.slice(0, limit).map(entry);
    const identity = { workspaceId: workspace, agentId: params.id, ownerId: agent.owner_id };
    const work = await db.all(`SELECT work_id, project, card_number, state, updated_at FROM secretary_work WHERE ${scope}
      AND project IN (SELECT value FROM json_each(?)) AND state NOT IN ('completed','stopped') ORDER BY updated_at DESC`, ...keys(identity), JSON.stringify(visible));
    return { items, nextBefore: rows.length > limit ? items.at(-1).id : null, mine, paused: !await secretaryRunning(db, identity),
      work: work.map(w => ({ workId: w.work_id, project: w.project, cardId: w.card_number, state: w.state, at: w.updated_at })) };
  });

  async function owned({ me, params }) {
    requireHuman(me);
    const ai = await myAi(me, params.id, { allowExternal: true });
    if (!ai.is_external) throw denied();
    return { workspaceId: workspaceOf(me), agentId: ai.id, ownerId: me.id, executorId: me.id, source: 'interactive', basis: 'owner' };
  }
  const denied = () => new ApiError(403, 'SECRETARY_FORBIDDEN', '祕書沒有此操作權限');
  for (const action of ['pause', 'resume']) route('POST', url + '/' + action, async args => {
    const identity = await owned(args);
    const enabled = await secretaryRunning(db, identity), paused = action === 'pause';
    await recordSecretaryActivity(db, { ...identity, action, result: 'allowed', before: { enabled }, after: { enabled: !paused } }, [
      [`INSERT INTO secretary_work (workspace_id, agent_id, owner_id, work_id, state, updated_at) VALUES (?,?,?,'',?,?)
        ON CONFLICT(workspace_id, agent_id, owner_id, work_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      [...keys(identity), paused ? 'paused' : 'running', new Date().toISOString()]],
    ]);
    return { paused };
  });

  // A manual status check is local to Aigile. It neither schedules nor sends
  // anything externally; future workers use the same work ID and permission gate.
  for (const action of ['track', 'check', 'stop']) route('POST', url + '/' + action, async args => {
    const identity = await owned(args);
    const body = await readJson(args.req);
    const existing = action === 'track' ? null : typeof body?.workId === 'string' && body.workId &&
      await db.get(`SELECT * FROM secretary_work WHERE ${scope} AND work_id = ?`, ...keys(identity), body.workId);
    if (!existing && action !== 'track') throw denied();
    const project = existing ? existing.project : body?.project;
    if (!args.me.projects.split(',').includes(project)) throw denied();
    const workId = existing ? existing.work_id : randId('work');
    const event = { ...identity, action, project, workId, before: existing ? { state: existing.state } : null };
    if (action === 'stop') {
      await recordSecretaryActivity(db, { ...event, result: 'allowed', state: 'stopped', after: { state: 'stopped' } });
      return { workId, state: 'stopped' };
    }
    const access = { ...identity, project, workId: existing?.work_id };
    if (!await canSecretary(db, { ...access, action: 'monitor' }) || !await canSecretary(db, { ...access, action: 'read' })) {
      await recordSecretaryActivity(db, { ...event, result: 'refused' });
      throw denied();
    }
    const ref = existing ? existing.card_uid : await seqOfCardId(body.cardId);
    const card = ref && await db.get(`SELECT uid, seq, proj_no, project, status FROM cards WHERE ${existing ? 'uid' : 'seq'} = ? AND project = ? AND type <> ?`, ref, project, NOTE);
    if (!card) {
      await recordSecretaryActivity(db, { ...event, result: 'failed' });
      throw denied();
    }
    const state = card.status === '受阻' ? 'anomaly' : ['已完成', '已封存'].includes(card.status) ? 'completed' : 'tracking';
    const after = { state, cardId: pubNo(card) };
    await recordSecretaryActivity(db, { ...event, result: 'allowed', state, cardUid: card.uid, after });
    return { workId, ...after };
  });
}
