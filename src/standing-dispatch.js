import { canPropose, standingGuard } from './standing-grants.js';
import { recordSecretaryActivity, secretaryRunning } from './secretary-activity.js';

// New work the external secretary assigns inside a standing grant the owner
// confirmed in Aigile for one project, work type and assignee. No per-instance
// approval is asked for; instead every run, whether now, at its scheduled time,
// after a failure or by another executor, rechecks the original grant id, the
// secretary delegation, the assignee and the owner's rights, and the card is
// inserted only while that exact grant is still active. A grant that lapsed or
// was revoked stops the dispatch for good; a new grant never revives it.
export const STANDING_ID = /^G-([0-9a-f-]{36})$/;
const WORK = ['title', 'reason', 'next', 'criteria'];
const ATTEMPTS = 5;
const STALE_MS = 5 * 60_000;
const MAX_AHEAD_MS = 30 * 86400_000;
const BATCH = 50;
const pick = (args, keys) => Object.fromEntries(keys.filter(k => args[k] !== undefined).map(k => [k, args[k]]));

const jobOf = row => ({ grantId: row.grant_id, agentId: row.agent_id, ownerId: row.owner_id, workspaceId: row.workspace_id,
  project: row.project, workType: row.work_type, targetId: row.target_id, action: 'dispatch.plan' });
const identityOf = row => ({ agentId: row.agent_id, ownerId: row.owner_id, workspaceId: row.workspace_id, project: row.project });

async function grantActive(db, row) {
  const [guard, params] = standingGuard(jobOf(row));
  return !!await db.get(`SELECT 1 WHERE ${guard}`, ...params);
}
// The ChatGPT connection that asked for the work still exists and has not expired. A
// disconnected, revoked or expired connection may not leave work running behind it;
// the owner's grant itself stays.
async function connectionLive(db, row) {
  return !row.connection_id || !!await db.get('SELECT 1 AS x FROM chatgpt_grants WHERE code_hash = ? AND expires_at > ?', row.connection_id, Date.now());
}

// The time a scheduled dispatch may run: now when absent, otherwise an ISO time
// at most 30 days ahead. Returns undefined when the value cannot be used.
export function dueTime(notBefore, now = Date.now()) {
  if (notBefore === undefined) return new Date(now).toISOString();
  const at = Date.parse(notBefore);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(notBefore) || !Number.isFinite(at) || at > now + MAX_AHEAD_MS) return undefined;
  return new Date(Math.max(at, now)).toISOString();
}

/**
 * scopeOf(identity) gives { act, card } acting as the secretary's own AI identity
 * through the board's routes, so card rules, roles and workflows still apply.
 */
export function standingDispatcher({ db, pubNo, scopeOf, withWorkspaceWrite, takers }) {
  const now = () => new Date().toISOString();
  const event = (row, source) => ({ ...identityOf(row), action: 'dispatch.standing', basis: 'delegation', basisId: row.grant_id,
    approval: 'not_required', source });
  async function stop(row, reason, source, result = 'refused') {
    await db.run("UPDATE standing_dispatches SET state = 'stopped', reason = ?, updated_at = ? WHERE id = ? AND state <> 'dispatched'",
      reason, now(), row.id);
    await recordSecretaryActivity(db, { ...event(row, source), result });
    return 'stopped';
  }
  const release = (row, attempts = row.attempts) => db.run(`UPDATE standing_dispatches SET state = 'scheduled', attempts = ?, updated_at = ?
    WHERE id = ? AND state = 'running'`, attempts, now(), row.id);

  // Run one claimed row. Returns the row's new state.
  async function execute(row, source) {
    if (!await grantActive(db, row)) return stop(row, 'revoked', source);
    if (!await connectionLive(db, row)) return stop(row, 'disconnected', source);
    // The owner's pause holds the work without ending it.
    if (!await secretaryRunning(db, identityOf(row))) { await release(row); return 'scheduled'; }
    if (!await canPropose(db, jobOf(row))) return stop(row, 'revoked', source);
    // The workflow would hand the card to someone else: refuse before anything exists.
    if (takers && await takers({ project: row.project, type: '工作', ownerId: row.target_id })) return stop(row, 'refused', source);
    const { act, card } = scopeOf(identityOf(row));
    let r;
    try {
      r = await act('POST', '/api/cards', { project: row.project, type: '工作', status: '待處理', ...pick(JSON.parse(row.payload), WORK),
        ownerId: row.target_id, requestId: 'standing:' + row.id },
      { id: row.id, dispatch: { ownerId: row.target_id, project: row.project }, when: standingGuard(jobOf(row)) });
    } catch (error) {
      console.error('standing dispatch failed:', error?.message);
      r = { status: 500 };
    }
    if (r.status < 300) {
      const c = await card(r.body.cardId);
      if (!c) return stop(row, 'refused', source, 'failed');
      await db.run("UPDATE standing_dispatches SET state = 'dispatched', card_seq = ?, reason = NULL, updated_at = ? WHERE id = ?", c.seq, now(), row.id);
      await recordSecretaryActivity(db, { ...event(row, source), result: 'allowed', after: { cardId: pubNo(c), version: c.version } });
      return 'dispatched';
    }
    if (r.status >= 500 || r.status === 429) {
      const attempts = row.attempts + 1;
      if (attempts >= ATTEMPTS) return stop(row, 'failed', source, 'failed');
      await release(row, attempts);
      await recordSecretaryActivity(db, { ...event(row, source), result: 'retry' });
      return 'scheduled';
    }
    return stop(row, r.body?.error?.code === 'STANDING_ENDED' ? 'revoked' : 'refused', source);
  }

  // Only one executor holds a row at a time; an abandoned claim is taken over,
  // which is safe because the card's request key admits a single card.
  async function claim(row) {
    const at = now();
    const claimed = await db.run(`UPDATE standing_dispatches SET state = 'running', updated_at = ?
      WHERE id = ? AND (state = 'scheduled' OR (state = 'running' AND updated_at < ?))`,
    at, row.id, new Date(Date.now() - STALE_MS).toISOString());
    return claimed.changes ? { ...row, state: 'running', updated_at: at } : null;
  }

  // Record a new dispatch under grantId and run it now when it is due.
  // Returns { row, duplicate } or { refused: true }.
  async function create(identity, { grantId, workType, targetId, connection, requestId, work, why, due }) {
    const { agentId, ownerId, workspaceId, project } = identity;
    const byRequest = () => db.get('SELECT * FROM standing_dispatches WHERE agent_id = ? AND request_id = ?', agentId, requestId);
    const known = await byRequest();
    if (known) return { row: known, duplicate: true };
    // The same work re-sent under a new key while the first is still open.
    const twin = await db.get(`SELECT d.* FROM standing_dispatches d LEFT JOIN cards c ON c.seq = d.card_seq
      WHERE d.grant_id = ? AND d.title = ? AND (d.state IN ('scheduled', 'running')
        OR (d.state = 'dispatched' AND c.status NOT IN ('已完成', '已封存')))
      ORDER BY d.created_at LIMIT 1`, grantId, work.title);
    if (twin) return { row: twin, duplicate: true };
    const id = crypto.randomUUID(), at = now();
    const job = { grantId, agentId, ownerId, workspaceId, project, workType, targetId, action: 'dispatch.plan' };
    const [guard, params] = standingGuard(job);
    const runNow = due <= at;
    const inserted = await db.run(`INSERT INTO standing_dispatches (id, grant_id, connection_id, workspace_id, agent_id, owner_id, project,
        work_type, target_id, request_id, title, payload, not_before, state, created_at, updated_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT (agent_id, request_id) DO NOTHING`,
    id, grantId, connection, workspaceId, agentId, ownerId, project, workType, targetId, requestId, work.title,
    JSON.stringify({ ...work, why }), runNow ? at : due, runNow ? 'running' : 'scheduled', at, at, ...params);
    if (!inserted.changes) {
      const raced = await byRequest();
      return raced ? { row: raced, duplicate: true } : { refused: true };
    }
    let row = await db.get('SELECT * FROM standing_dispatches WHERE id = ?', id);
    if (runNow) {
      await execute(row, 'interactive');
      row = await db.get('SELECT * FROM standing_dispatches WHERE id = ?', id);
    } else {
      await recordSecretaryActivity(db, { ...event(row, 'interactive'), result: 'allowed' });
    }
    return { row, duplicate: false };
  }

  // Due rows, rows whose grant ended, and abandoned claims.
  async function run(at = Date.now()) {
    const iso = new Date(at).toISOString(), stale = new Date(Date.now() - STALE_MS).toISOString();
    const rows = await db.all(`SELECT * FROM standing_dispatches
      WHERE (state = 'scheduled' AND (not_before <= ? OR grant_id IN (SELECT id FROM standing_grants
          WHERE ended_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?))
          OR (connection_id IS NOT NULL AND connection_id NOT IN (SELECT code_hash FROM chatgpt_grants))))
        OR (state = 'running' AND updated_at < ?)
      ORDER BY not_before, id LIMIT ?`, iso, now(), stale, BATCH);
    const out = { dispatched: 0, stopped: 0 };
    for (const row of rows) {
      const held = await claim(row);
      if (!held) continue;
      const state = await withWorkspaceWrite(row.workspace_id, async () => {
        if (held.not_before > iso && await grantActive(db, held) && await connectionLive(db, held)) { await release(held); return 'scheduled'; }
        return execute(held, 'background');
      });
      if (state in out) out[state]++;
    }
    return out;
  }

  return { create, run, grantActive: async row => await grantActive(db, row) && await connectionLive(db, row) };
}
