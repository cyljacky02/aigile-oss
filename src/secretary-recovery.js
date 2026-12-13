import { canSecretary } from './secretary-authz.js';
import { recordSecretaryActivity, secretaryRunning } from './secretary-activity.js';
import { hasScope } from './chatgpt-scope.js';

// Catch-up for a secretary's blocked-card reminders. An accepted callback only
// proves a reminder arrived; the work is handled once a result is recorded.
// Aigile keeps the clock. Past the time limit it re-reads the card and the
// secretary's comments, then re-notifies the secretary or reminds the owner as
// the project's standing rule says (the default re-notifies once, then tells the
// owner). Resolved, paused, revoked and finished work is never chased. Every
// step is guarded by the state it read, so a retry, a second process, a restart,
// downtime or a late event never chases twice: one re-notification per time
// limit, and at most one owner reminder per reminder.
const BLOCKED = '受阻';
const DEFAULT_POLICY = { timeoutMinutes: 60, onTimeout: 'renotify', ruleId: null, agentRuns: false };
const RENOTIFY_ROUNDS = 1;
const CLOSED = ['completed', 'failed'];
// The chase is over for these; a late result can still finish the task.
const SETTLED = ['owner_reminded', 'expired', 'handed_off'];
// Conditions under which Aigile may not chase; the clock restarts once it may.
const HOLDS = ['paused', 'tracking_ended', 'revoked'];
const REPORT_DAYS = 7, REPORT_MAX = 500;
const iso = ms => new Date(ms).toISOString();
const parse = text => { try { return JSON.parse(text); } catch { return null; } };
const count = (list, key) => list.reduce((out, item) => (item[key] ? { ...out, [item[key]]: (out[item[key]] ?? 0) + 1 } : out), {});

// What still stands between a reminder and a result, from what Aigile can see.
function liveReason(task, claimUntil, deliveries, reads, at) {
  if (task === 'awaiting_owner') return 'awaiting_owner';
  if (task === 'in_progress') return claimUntil > at ? 'in_progress' : 'claim_expired';
  if (!deliveries.some(d => d.first_accepted_at || d.accepted_at)) return 'not_delivered';
  return reads.length ? 'read_no_result' : 'no_follow_up';
}

// `backup` is where a fee-authorized cloud backup may take over an overdue item
// before the owner is reminded. It is off unless provided, and must return true
// only once the backup accepted the item, or 'busy' when another executor holds
// it right now (nothing to chase then). A backup that later fails hands the item
// back with the reason 'backup_failed', and the owner is reminded as usual.
export function registerSecretaryRecovery({ db, route, owned, ApiError, allowed, withWorkspaceWrite, secondaryWritesReady, backup = null }) {
  const identity = row => ({ workspaceId: row.workspace_id, agentId: row.agent_id, ownerId: row.owner_id });
  const activity = (who, event) => recordSecretaryActivity(db, { ...who, source: 'background', ...event });

  async function policyOf(who, project) {
    const rule = await db.get(`SELECT id, timeout_minutes, on_timeout, notify FROM secretary_rules WHERE workspace_id = ? AND agent_id = ?
      AND owner_id = ? AND project = ? AND status = 'active' AND trigger_spec LIKE ? ORDER BY created_at, id LIMIT 1`,
    who.workspaceId, who.agentId, who.ownerId, project, '%"card.blocked"%');
    if (!rule) return DEFAULT_POLICY;
    return { timeoutMinutes: rule.timeout_minutes, onTimeout: rule.on_timeout, ruleId: rule.id,
      agentRuns: (parse(rule.notify) ?? []).includes('agent') };
  }
  // The standing rule's own run for the same blocked card, if it notifies the agent.
  const ruleRun = (policy, a) => policy.agentRuns ? db.get(`SELECT * FROM secretary_rule_runs WHERE rule_id = ? AND subject = ? AND created_at >= ?
    ORDER BY created_at DESC, id DESC LIMIT 1`, policy.ruleId, a.card_uid, a.blocked_since) : null;

  // The connection state of one secretary, read once per pass.
  async function contextOf(who) {
    const subs = await db.all(`SELECT * FROM secretary_subscriptions WHERE workspace_id = ? AND agent_id = ? AND owner_id = ? AND ended_at IS NULL`,
      who.workspaceId, who.agentId, who.ownerId);
    const grants = new Map();
    for (const s of subs) {
      if (grants.has(s.grant_hash)) continue;
      const g = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', s.grant_hash);
      grants.set(s.grant_hash, !!g && g.ai_id === who.agentId && hasScope(g, 'events.subscribe') && await allowed(g));
    }
    const policies = new Map();
    return {
      running: await secretaryRunning(db, who),
      tracking: project => subs.filter(s => (parse(s.projects) ?? []).includes(project)),
      // Subscription liveness is a fact of now, not of the tick being evaluated.
      reachable: project => subs.some(s => (parse(s.projects) ?? []).includes(project) && Number(s.expires_at) > Date.now() && grants.get(s.grant_hash)),
      policy: async project => {
        if (!policies.has(project)) policies.set(project, await policyOf(who, project));
        return policies.get(project);
      },
    };
  }

  const note = (who, a, key, text, at) => [
    [`INSERT INTO dms (id, human_id, ai_id, from_id, text, project, request_id, created_at) VALUES (?,?,?,'system',?,?,?,?)
      ON CONFLICT DO NOTHING`, ['dm_' + key, who.ownerId, who.agentId, text, a.project, 'followup:' + key, at]],
    [`INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES (?,?,?,'["dm"]',?)
      ON CONFLICT DO NOTHING`, ['notif_' + key, who.ownerId, 'dm_' + key, at]],
  ];
  function reminderText(a, reason) {
    if (reason === 'awaiting_owner') return `[追蹤] ${a.card_number} 的受阻提醒正等你決定，祕書已標示待你處理，時限已過。請到 Aigile 查看。`;
    const why = reason === 'agent_unreachable' ? '，祕書的事件訂閱已過期，無法再通知'
      : reason === 'not_delivered' ? '，通知一直沒有送達祕書'
        : reason === 'backup_failed' ? '，你指定的雲端備援也沒能完成' : '';
    const again = a.wake_round ? `（已重新通知祕書 ${a.wake_round} 次）` : '';
    return `[追蹤] ${a.card_number} 的受阻提醒在時限內沒有祕書的處理結果${again}${why}。請到 Aigile 查看。`;
  }

  // One version-checked write closes the shared task, exactly like a surface would.
  // Only a surface closes work awaiting the owner: the decision is the owner's.
  const closeTask = (a, state, position, text, at) => db.run(`UPDATE secretary_alerts SET task_state = ?, task_version = task_version + 1,
      task_surface = 'unknown', task_position = ?, task_note = ?, task_at = ?, claim_until = NULL
    WHERE id = ? AND task_version = ? AND task_state NOT IN ('completed', 'failed', 'awaiting_owner')`, state, position, text, at, a.id, a.task_version);
  const close = (a, at, extra = {}) => db.run(`UPDATE secretary_followups SET closed_at = ?, updated_at = ?,
      reason = COALESCE(?, reason), evidence = COALESCE(?, evidence) WHERE item_id = ? AND closed_at IS NULL`,
  at, at, extra.reason ?? null, extra.evidence ?? null, a.id);
  const mark = (a, at, fields) => {
    const keys = Object.keys(fields);
    return db.run(`UPDATE secretary_followups SET ${keys.map(k => k + ' = ?').join(', ')}, updated_at = ? WHERE item_id = ? AND closed_at IS NULL`,
      ...keys.map(k => fields[k]), at, a.id);
  };

  async function follow(a, now, ctx) {
    const who = identity(a), at = iso(now);
    if (!a.since) {
      await db.run(`INSERT INTO secretary_followups (item_id, workspace_id, agent_id, owner_id, project, since, state, updated_at)
        VALUES (?,?,?,?,?,?,'waiting',?) ON CONFLICT(item_id) DO NOTHING`, a.id, who.workspaceId, who.agentId, who.ownerId, a.project, a.detected_at, at);
      Object.assign(a, await db.get('SELECT since, state AS f_state, reason AS f_reason FROM secretary_followups WHERE item_id = ?', a.id));
    }
    const policy = await ctx.policy(a.project);
    const base = { project: a.project, workId: a.id, basis: policy.ruleId ? 'rule' : 'delegation' };
    // Finished or gone: nothing left to chase. A result also closes the rule's run for the same card.
    if (CLOSED.includes(a.task_state)) {
      const run = await ruleRun(policy, a);
      if (run?.state === 'pending') {
        const [closed] = await db.batch([["UPDATE secretary_rule_runs SET state = ?, closed_at = ? WHERE id = ? AND state = 'pending'", [a.task_state, at, run.id]]]);
        if (closed) await activity(who, { ...base, action: 'rule.result', workId: policy.ruleId, basis: 'rule', result: 'allowed', after: { state: a.task_state } });
      }
      await close(a, at);
      return 0;
    }
    if (a.resolved_at) {
      await close(a, at, { reason: a.resolution === 'unblocked' ? null : HOLDS.includes(a.f_reason) ? a.f_reason : 'tracking_stopped' });
      return 0;
    }
    // Aigile may not chase: the clock restarts once it may. Written only when the hold changes.
    const hold = async reason => {
      if (a.f_reason !== reason) await mark(a, at, { reason, since: at });
      return 0;
    };
    if (!ctx.running) return hold('paused');
    const subs = ctx.tracking(a.project);
    if (!subs.length) return hold('tracking_ended');
    let permitted = false;
    for (const s of subs) {
      const workId = (parse(s.work) ?? {})[a.project];
      if (await canSecretary(db, { ...who, project: a.project, action: 'monitor', workId })
        && await canSecretary(db, { ...who, project: a.project, action: 'read' })) { permitted = true; break; }
    }
    if (!permitted) return hold('revoked');
    if (HOLDS.includes(a.f_reason)) {
      await mark(a, at, { reason: null, since: at });
      return 0;
    }

    // A standing rule that wakes the agent for this card carries the chase through its own run.
    const run = await ruleRun(policy, a);
    if (run) {
      if (run.state === 'pending') {
        if (a.f_state !== 'by_rule') await mark(a, at, { state: 'by_rule' });
        return 0;
      }
      // A closed run means the agent handled the wake-up, not the owner's decision; awaiting_owner stays open.
      if (CLOSED.includes(run.state) && a.task_state !== 'awaiting_owner') {
        if ((await closeTask(a, run.state, 'rule_run', 'Recorded on the standing-rule run for this card.', at)).changes) {
          await close(a, at, { evidence: run.wake_round > 0 ? 'rule_run_retry' : 'rule_run' });
        }
        return 0;
      }
      if (run.state === 'timed_out' && !SETTLED.includes(a.f_state)) {
        await mark(a, at, { state: 'owner_reminded', owner_reminded_at: run.closed_at ?? at });
        return 0;
      }
    }

    const deliveries = await db.all('SELECT accepted_at, first_accepted_at FROM secretary_deliveries WHERE item_id = ?', a.id);
    const reads = await db.all('SELECT read_at FROM secretary_reads WHERE item_id = ?', a.id);
    const reason = liveReason(a.task_state, a.claim_until ?? '', deliveries, reads, at);
    const claimed = a.task_state === 'in_progress' && a.claim_until > at;
    const due = Math.max(Date.parse(a.since) + policy.timeoutMinutes * 60_000, claimed ? Date.parse(a.claim_until) : 0);
    if (now < due) {
      if (a.f_reason !== reason) await mark(a, at, { reason });
      return 0;
    }

    // Catch-up check: re-read the card and the secretary's comments on it before chasing anyone.
    const card = await db.get('SELECT seq, status, project FROM cards WHERE uid = ?', a.card_uid);
    if (!card || card.status !== BLOCKED || card.project !== a.project) {
      await db.run("UPDATE secretary_alerts SET resolved_at = ?, resolution = 'unblocked', sent_at = NULL WHERE id = ? AND resolved_at IS NULL", at, a.id);
      await close(a, at);
      return 0;
    }
    const comment = await db.get(`SELECT m.id FROM card_msgs cm JOIN messages m ON m.id = cm.message_id
      WHERE cm.card_seq = ? AND m.author_id = ? AND m.project = ? AND m.workspace_id = ? AND m.deleted_at IS NULL AND m.created_at >= ?
      ORDER BY m.seq LIMIT 1`, card.seq, who.agentId, a.project, who.workspaceId, a.detected_at);
    if (comment && a.task_state !== 'awaiting_owner') {
      if ((await closeTask(a, 'completed', 'recovery', 'Aigile found the secretary\'s comment on this card after the time limit.', at)).changes) {
        await close(a, at, { evidence: 'comment' });
        await activity(who, { ...base, action: 'tracking.recover', result: 'allowed', after: { task: 'completed', cardId: a.card_number } });
        return 1;
      }
      return 0;
    }
    if (SETTLED.includes(a.f_state)) {
      if (a.f_reason !== reason && !['agent_unreachable', 'backup'].includes(a.f_reason)) await mark(a, at, { reason });
      return 0;
    }
    if (policy.onTimeout === 'expire') {
      await mark(a, at, { state: 'expired', reason });
      await activity(who, { ...base, action: 'tracking.expire', result: 'failed', after: { state: 'no_response', cardId: a.card_number } });
      return 1;
    }
    const reachable = ctx.reachable(a.project);
    if (policy.onTimeout === 'renotify' && a.task_state !== 'awaiting_owner' && a.wake_round < RENOTIFY_ROUNDS && reachable) {
      const [bumped] = await db.batch([['UPDATE secretary_alerts SET wake_round = wake_round + 1 WHERE id = ? AND wake_round = ? AND resolved_at IS NULL',
        [a.id, a.wake_round]]]);
      if (!bumped) return 0;
      await mark(a, at, { state: 'renotified', since: at, reason });
      await activity(who, { ...base, action: 'tracking.renotify', result: 'retry', after: { state: 'no_response', cardId: a.card_number } });
      return 1;
    }
    const taken = backup ? await backup({ ...who, kind: 'alert', itemId: a.id, project: a.project, reason, basis: base.basis }) : false;
    if (taken === 'busy') return 0;
    if (taken) {
      await mark(a, at, { state: 'handed_off', reason: 'backup' });
      return 1;
    }
    const why = a.f_reason === 'backup_failed' ? 'backup_failed' : reason === 'awaiting_owner' || reachable ? reason : 'agent_unreachable';
    // The notice keys on the reminder, so a concurrent pass cannot send a second one.
    const [first] = await db.batch([
      [`UPDATE secretary_followups SET state = 'owner_reminded', owner_reminded_at = ?, reason = ?, updated_at = ?
        WHERE item_id = ? AND closed_at IS NULL AND state NOT IN ('owner_reminded', 'expired', 'handed_off')`, [at, why, at, a.id]],
      ...note(who, a, 'followup_' + a.id, reminderText(a, why), at),
    ]);
    if (first) await activity(who, { ...base, action: 'tracking.remind_owner', result: 'failed', after: { state: 'no_response', cardId: a.card_number } });
    return first ? 1 : 0;
  }

  async function run(now = Date.now()) {
    const secondary = await secondaryWritesReady();
    const rows = await db.all(`SELECT a.*, f.since, f.state AS f_state, f.reason AS f_reason FROM secretary_alerts a
      LEFT JOIN secretary_followups f ON f.item_id = a.id
      WHERE (f.item_id IS NULL AND a.resolved_at IS NULL) OR (f.item_id IS NOT NULL AND f.closed_at IS NULL)
      ORDER BY a.workspace_id, a.agent_id, a.owner_id, a.detected_at, a.id`);
    const groups = new Map();
    for (const a of rows) {
      const key = JSON.stringify([a.workspace_id, a.agent_id, a.owner_id]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }
    let acted = 0, failed = 0;
    for (const list of groups.values()) {
      const who = identity(list[0]);
      if (who.workspaceId !== 'default' && !secondary) continue;
      try {
        await withWorkspaceWrite(who.workspaceId, async () => {
          const ctx = await contextOf(who);
          for (const a of list) acted += await follow(a, now, ctx);
        });
      } catch (error) {
        failed++;
        if (!(error instanceof ApiError)) console.error('secretary recovery failed:', error?.message);
      }
    }
    return { followed: rows.length, acted, failed };
  }

  // Every eligible event is the denominator: each reminder and each rule run left
  // for the agent, delivered or not, with what came back and why it is not done.
  route('GET', '/api/my-ais/:id/secretary/recovery', async args => {
    const who = await owned(args);
    const visible = JSON.stringify(String(args.me.projects ?? '').split(',').filter(Boolean));
    const days = Math.min(30, Math.max(1, Number.parseInt(args.url?.searchParams.get('days'), 10) || REPORT_DAYS));
    const from = iso(Date.now() - days * 86400_000), at = iso(Date.now());
    const alerts = await db.all(`SELECT a.*, f.state AS f_state, f.reason AS f_reason, f.evidence, f.owner_reminded_at
      FROM secretary_alerts a LEFT JOIN secretary_followups f ON f.item_id = a.id
      WHERE a.workspace_id = ? AND a.agent_id = ? AND a.owner_id = ? AND a.detected_at >= ? AND a.project IN (SELECT value FROM json_each(?))
      ORDER BY a.detected_at DESC, a.id LIMIT ?`, who.workspaceId, who.agentId, who.ownerId, from, visible, REPORT_MAX);
    const runs = await db.all(`SELECT r.*, s.project FROM secretary_rule_runs r JOIN secretary_rules s ON s.id = r.rule_id
      WHERE s.workspace_id = ? AND s.agent_id = ? AND s.owner_id = ? AND s.notify LIKE ? AND r.created_at >= ?
        AND s.project IN (SELECT value FROM json_each(?)) ORDER BY r.created_at DESC, r.id LIMIT ?`,
    who.workspaceId, who.agentId, who.ownerId, '%"agent"%', from, visible, REPORT_MAX);
    const ids = JSON.stringify([...alerts.map(a => a.id), ...runs.map(r => r.id)]);
    const deliveries = await db.all('SELECT item_id, accepted_at, first_accepted_at FROM secretary_deliveries WHERE item_id IN (SELECT value FROM json_each(?))', ids);
    const reads = await db.all('SELECT item_id, read_at FROM secretary_reads WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY read_at', ids);
    const of = (list, id) => list.filter(x => x.item_id === id);
    const firstAccepted = ds => ds.map(d => d.first_accepted_at ?? d.accepted_at).filter(Boolean).sort()[0] ?? null;
    const items = [];
    for (const a of alerts) {
      const ds = of(deliveries, a.id), rs = of(reads, a.id);
      const result = a.task_state === 'completed'
        ? (a.wake_round > 0 || a.owner_reminded_at || ['comment', 'rule_run_retry', 'backup'].includes(a.evidence) ? 'recovered' : 'completed')
        : a.task_state === 'failed' ? 'failed'
          : a.resolved_at ? (a.resolution === 'unblocked' ? 'resolved' : 'stopped')
            : a.f_state === 'expired' ? 'expired' : a.task_state === 'awaiting_owner' ? 'awaiting_owner' : 'open';
      let reason = null;
      if (result === 'stopped') reason = HOLDS.includes(a.f_reason) ? a.f_reason : 'tracking_stopped';
      else if (!['completed', 'recovered', 'failed', 'resolved'].includes(result)) {
        reason = a.f_state === 'handed_off' ? 'backup'
          : [...HOLDS, 'agent_unreachable', 'backup_failed'].includes(a.f_reason) ? a.f_reason : liveReason(a.task_state, a.claim_until ?? '', ds, rs, at);
      }
      items.push({ kind: 'alert', itemId: a.id, project: a.project, cardId: a.card_number, occurredAt: a.blocked_since, detectedAt: a.detected_at,
        delivered: !!firstAccepted(ds), deliveredAt: firstAccepted(ds), readBack: rs.length > 0 || a.task_version > 0, readAt: rs[0]?.read_at ?? null,
        task: a.task_state, result, reason, renotified: a.wake_round, ownerRemindedAt: a.owner_reminded_at ?? null,
        evidence: ['comment', 'backup'].includes(a.evidence) ? a.evidence : a.evidence ? 'rule_run' : null, resultAt: a.task_at ?? a.resolved_at ?? null });
    }
    for (const r of runs) {
      const ds = of(deliveries, r.id), rs = of(reads, r.id);
      const delivered = !!firstAccepted(ds);
      const result = { completed: r.wake_round > 0 ? 'recovered' : 'completed', failed: 'failed', timed_out: 'timed_out', missed: 'missed',
        resolved: 'resolved', stopped: 'stopped' }[r.state] ?? 'open';
      const reason = ['completed', 'recovered', 'failed', 'resolved'].includes(result) ? null
        : result === 'missed' ? 'missed' : result === 'stopped' ? 'rule_stopped' : liveReason('pending', '', ds, rs, at);
      items.push({ kind: 'rule_run', itemId: r.id, ruleId: r.rule_id, project: r.project, occurredAt: r.slot_at, detectedAt: r.created_at,
        delivered, deliveredAt: firstAccepted(ds), readBack: rs.length > 0 || CLOSED.includes(r.state), readAt: rs[0]?.read_at ?? null,
        result, reason, renotified: r.wake_round, ownerRemindedAt: r.state === 'timed_out' ? r.closed_at : null, evidence: null,
        resultAt: r.closed_at ?? null });
    }
    items.sort((x, y) => (y.detectedAt ?? '').localeCompare(x.detectedAt ?? ''));
    return { generatedAt: at, since: from, truncated: alerts.length === REPORT_MAX || runs.length === REPORT_MAX,
      totals: { events: items.length, delivered: items.filter(i => i.delivered).length, readBack: items.filter(i => i.readBack).length,
        renotified: items.filter(i => i.renotified > 0).length, ownerReminded: items.filter(i => i.ownerRemindedAt).length,
        results: count(items, 'result'), reasons: count(items, 'reason') },
      items };
  });

  return { run };
}
