#!/usr/bin/env node
// Evidence collector for the #30 live acceptance. Dumps, for one time window, the audit, secretary
// activity, tracking, recovery, coordination, rule, approval and dispatch records the acceptance
// matrix (docs/acceptance/chatgpt-external-agent.md) decides on, as redacted JSON + Markdown.
//
//   AIGILE_BASE_URL=https://station AIGILE_ADMIN_USER=… AIGILE_ADMIN_PASSWORD=… \
//     node scripts/acceptance/collect-evidence.mjs --from 2026-12-14T01:00:00Z [--until …] \
//       [--label run-a] [--out DIR] [--db /path/to/switch.db] [--agent p_…]
//
// API mode (always): admin audit log + the owner's My AI secretary endpoints. The owner's password
// comes from the seed state file (seed-live.mjs) or AIGILE_OWNER_USER / AIGILE_OWNER_PASSWORD.
// DB mode (--db, SQLite, opened read-only): the named queries in QUERIES below, for complete
// per-delivery rows the API truncates (tracking lists the last 50 alerts and 20 subscriptions).
// Output never contains tokens, credentials, hashes, card titles, message text, notes or chat text;
// a final scan refuses to write if anything secret-looking or a fixture canary slipped through.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { adminLogin, baseUrl, client, env, loadState, parseArgs, passwordLogin, redact, statePath } from './lib.mjs';

const { flags } = parseArgs(process.argv.slice(2));
if (!flags.from) {
  console.error('usage: collect-evidence.mjs --from <ISO time> [--until <ISO time>] [--label name] [--out dir] [--db switch.db] [--agent id]');
  process.exit(2);
}
const from = new Date(flags.from).toISOString();
const until = new Date(flags.until || Date.now()).toISOString();
const label = String(flags.label || from.replace(/[^0-9]/g, '').slice(0, 12)).replace(/[^\w.-]/g, '_');
const base = baseUrl();
const http = client(base);
const state = loadState(statePath(base));
const fixture = state.fixture || {};
const agentId = flags.agent || fixture.agents?.secretary;
if (!agentId) throw new Error('no secretary id: pass --agent or seed the station first');
const outDir = flags.out || path.join(os.homedir(), '.local', 'state', 'aigile-acceptance', 'evidence', label);
const inWindow = at => at && at >= from && at < until;

// Named SQL used by the matrix ("Evidence" column). Parameters: :agent, :from, :until.
// Only identifiers, states, enums and times are selected; free text and secrets never are.
export const QUERIES = {
  'Q-audit': `SELECT seq, at, action, project, actor_id, target_id, detail FROM audit_log
    WHERE at >= :from AND at < :until AND (action LIKE 'chatgpt.%' OR action LIKE 'secretary.%') ORDER BY seq`,
  'Q-grants': `SELECT ai_id, project, card_number, scope, expires_at, verified_at, access_hash IS NOT NULL AS connected,
    test_events IS NOT NULL AS has_test_events FROM chatgpt_grants WHERE ai_id = :agent`,
  'Q-subscriptions': `SELECT id, event, projects, surface, started_at, renewed_at, expires_at, ended_at, end_reason, last_sent_at, last_status
    FROM secretary_subscriptions WHERE agent_id = :agent AND started_at < :until AND (ended_at IS NULL OR ended_at >= :from) ORDER BY started_at`,
  'Q-alerts': `SELECT id, project, card_number, blocked_since, detected_at, event_id, attempts, sent_at, accepted_at, last_status, read_at,
    resolved_at, resolution, task_state, task_version, task_surface, task_at, claim_until, wake_round
    FROM secretary_alerts WHERE agent_id = :agent AND detected_at >= :from AND detected_at < :until ORDER BY detected_at`,
  'Q-rule-runs': `SELECT r.id, r.rule_id, s.project, s.action, s.notify, s.on_timeout, s.timeout_minutes, s.status AS rule_status, r.slot, r.slot_at,
    r.state, r.due_at, r.created_at, r.notified_at, r.closed_at, r.wake_round, w.event_id, w.accepted_at AS wake_accepted_at, w.last_status AS wake_status
    FROM secretary_rule_runs r JOIN secretary_rules s ON s.id = r.rule_id LEFT JOIN secretary_rule_wakes w ON w.run_id = r.id
    WHERE s.agent_id = :agent AND r.created_at >= :from AND r.created_at < :until ORDER BY r.created_at`,
  'Q-deliveries': `SELECT d.subscription_id, s.surface, d.item_id, d.kind, d.event_id, d.attempts, d.sent_at, d.first_accepted_at, d.accepted_at,
    d.last_status, d.wake_round FROM secretary_deliveries d JOIN secretary_subscriptions s ON s.id = d.subscription_id
    WHERE s.agent_id = :agent AND d.item_id IN (
      SELECT id FROM secretary_alerts WHERE agent_id = :agent AND detected_at >= :from AND detected_at < :until
      UNION SELECT r.id FROM secretary_rule_runs r JOIN secretary_rules u ON u.id = r.rule_id WHERE u.agent_id = :agent AND r.created_at >= :from AND r.created_at < :until)
    ORDER BY d.sent_at`,
  'Q-reads': `SELECT item_id, CASE WHEN position LIKE 'sub_%' THEN position WHEN position LIKE 'ses_%' THEN 'session' ELSE 'unattributed' END AS position,
    surface, read_at FROM secretary_reads WHERE item_id IN (
      SELECT id FROM secretary_alerts WHERE agent_id = :agent AND detected_at >= :from AND detected_at < :until
      UNION SELECT r.id FROM secretary_rule_runs r JOIN secretary_rules u ON u.id = r.rule_id WHERE u.agent_id = :agent AND r.created_at >= :from AND r.created_at < :until)
    ORDER BY read_at`,
  'Q-followups': `SELECT item_id, project, since, state, reason, evidence, owner_reminded_at, closed_at, updated_at
    FROM secretary_followups WHERE agent_id = :agent AND updated_at >= :from ORDER BY since`,
  'Q-asks': `SELECT id, project, card_number, monitor, anomaly_id, target_id, stage, message_id, asked_at, due_at, replied_at, reply_message_id,
    accepted_at, approval_id, reminded_at, closed_at, close_reason, created_at FROM secretary_asks WHERE agent_id = :agent AND updated_at >= :from ORDER BY created_at`,
  'Q-approvals': `SELECT id, project, action, request_id, version, state, expires_at, decided_by, decided_at, created_at, updated_at
    FROM secretary_approvals WHERE agent_id = :agent AND updated_at >= :from ORDER BY created_at`,
  'Q-standing-grants': `SELECT id, project, work_type, target_id, created_at, expires_at, ended_at, reason FROM standing_grants WHERE agent_id = :agent ORDER BY created_at`,
  'Q-standing-dispatches': `SELECT id, grant_id, project, work_type, target_id, request_id, not_before, state, attempts, card_seq, reason, created_at, updated_at
    FROM standing_dispatches WHERE agent_id = :agent AND updated_at >= :from ORDER BY created_at`,
  'Q-requests': `SELECT request_id, tool, state, updated_at FROM secretary_requests WHERE agent_id = :agent AND updated_at >= :from ORDER BY updated_at`,
  'Q-secretary-cards': `SELECT (SELECT value FROM app_settings WHERE key = 'pcode:' || c.project) || '-' || c.proj_no AS card_id, c.project, c.status,
    c.owner_id, c.request_id, c.version, c.created_at, c.updated_at FROM cards c WHERE c.created_by = :agent AND c.created_at >= :from AND c.created_at < :until ORDER BY c.seq`,
  'Q-secretary-messages': `SELECT id, project, created_at, length(text) AS text_length, reply_to IS NOT NULL AS is_reply
    FROM messages WHERE author_id = :agent AND created_at >= :from AND created_at < :until ORDER BY seq`,
  'Q-owner-reminders': `SELECT id, project, created_at, CASE WHEN text LIKE '[追蹤]%' THEN 'tracking' ELSE 'coordination' END AS kind
    FROM messages WHERE created_at >= :from AND created_at < :until AND (text LIKE '[追蹤]%' OR text LIKE '[祕書協調]%') ORDER BY seq`,
  // Exactly-once checks: every query must return zero rows.
  'Q-dup-secretary-cards': `SELECT project, COUNT(*) AS n, MIN(created_at) AS first_at FROM cards WHERE created_by = :agent AND created_at >= :from
    GROUP BY project, title HAVING COUNT(*) > 1`,
  'Q-dup-asks': `SELECT anomaly_id, COUNT(*) AS n FROM secretary_asks WHERE agent_id = :agent GROUP BY anomaly_id HAVING COUNT(*) > 1`,
  'Q-dup-dispatch-cards': `SELECT grant_id, COUNT(*) AS n FROM standing_dispatches WHERE agent_id = :agent AND card_seq IS NOT NULL AND updated_at >= :from
    GROUP BY grant_id, title HAVING COUNT(*) > 1`,
  'Q-dup-owner-reminders': `SELECT project, COUNT(*) AS n FROM messages WHERE created_at >= :from AND created_at < :until
    AND text LIKE '[追蹤]%' GROUP BY project, text HAVING COUNT(*) > 1`,
};
const ZERO_ROW_CHECKS = ['Q-dup-secretary-cards', 'Q-dup-asks', 'Q-dup-dispatch-cards', 'Q-dup-owner-reminders'];

async function ownerToken() {
  const user = env('AIGILE_OWNER_USER') || state.people?.owner?.username;
  const password = env('AIGILE_OWNER_PASSWORD') || state.people?.owner?.password;
  if (!user || !password) throw new Error('owner credentials unknown: seed first or set AIGILE_OWNER_USER / AIGILE_OWNER_PASSWORD');
  const token = await passwordLogin(http, user, password);
  if (!token) throw new Error('owner login failed');
  return token;
}

async function pages(fetchPage, keep) {
  const out = [];
  let before = null;
  for (let page = 0; page < 200; page++) {
    const body = await fetchPage(before);
    const items = body.items || [];
    out.push(...items.filter(keep));
    if (!body.nextBefore || !items.length || items.at(-1).at < from) break;
    before = body.nextBefore;
  }
  return out;
}

async function collectApi() {
  const admin = (await adminLogin(http)).token;
  const owner = await ownerToken();
  const a = `/api/my-ais/${agentId}`;
  const q = new URLSearchParams({ from, until, limit: '100' });
  const audit = await pages(before => http.get(admin, `/api/audit-log?${q}${before ? '&before=' + before : ''}`),
    row => /^(chatgpt|secretary)\./.test(row.action) || [fixture.agents?.secretary, agentId].includes(row.targetId));
  const activity = await pages(before => http.get(owner, `${a}/secretary/activity?limit=100${before ? '&before=' + before : ''}`), row => inWindow(row.at));
  const days = Math.min(30, Math.max(1, Math.ceil((Date.now() - Date.parse(from)) / 86400_000)));
  const optional = async url => { try { return await http.get(owner, url); } catch (error) { return { unavailable: error.status ?? String(error.message) }; } };
  const rules = await optional(`${a}/secretary/rules`);
  const ruleRuns = {};
  for (const rule of rules.items || []) ruleRuns[rule.id] = (await optional(`${a}/secretary/rules/${rule.id}/runs`)).items || [];
  const myAis = await http.get(owner, '/api/my-ais');
  return {
    agent: (myAis.items || myAis.ais || myAis).filter(x => x.participantId === agentId),
    workspacePolicy: { secretary: await http.get(admin, '/api/workspace/secretary-policy'), sharing: await http.get(admin, '/api/workspace/external-sharing') },
    delegation: await optional(`${a}/secretary`),
    sharing: await optional(`${a}/external-sharing`),
    monitors: await optional(`${a}/secretary/improvement-monitors`),
    standingGrants: await optional(`${a}/secretary/standing-grants`),
    tracking: await optional(`${a}/secretary/tracking`),
    recovery: await optional(`${a}/secretary/recovery?days=${days}`),
    coordination: await optional(`${a}/secretary/coordination`),
    rules, ruleRuns, audit, activity,
  };
}

async function collectDb(file) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  const out = {};
  try {
    for (const [name, sql] of Object.entries(QUERIES)) {
      const params = Object.fromEntries(Object.entries({ agent: agentId, from, until }).filter(([k]) => sql.includes(':' + k)));
      try { out[name] = db.prepare(sql).all(params).map(row => ({ ...row })); }
      catch (error) { out[name] = { error: error.message }; }
    }
  } finally { db.close(); }
  for (const row of Array.isArray(out['Q-audit']) ? out['Q-audit'] : []) if (typeof row.detail === 'string') { try { row.detail = JSON.parse(row.detail); } catch { /* keep */ } }
  return out;
}

// One ledger row per eligible event and surface: blocked reminders and agent rule runs detected in
// the window, delivered or not. Fields that the platform does not expose are "unknown".
function ledger(api, dbRows) {
  const subs = (dbRows?.['Q-subscriptions'] && !dbRows['Q-subscriptions'].error ? dbRows['Q-subscriptions'].map(s => ({
    id: s.id, surface: s.surface, startedAt: s.started_at, endedAt: s.ended_at, expiresAt: new Date(Number(s.expires_at)).toISOString(),
  })) : (api.tracking.subscriptions || []).map(s => ({ id: s.id, surface: s.surface, startedAt: s.startedAt, endedAt: s.endedAt, expiresAt: s.refreshBefore })));
  const recovery = new Map((api.recovery.items || []).map(item => [item.itemId, item]));
  const trackingAlerts = new Map((api.tracking.alerts || []).map(alert => [alert.alertId, alert]));
  const deliveries = dbRows?.['Q-deliveries']?.length !== undefined ? dbRows['Q-deliveries'] : null;
  const reads = dbRows?.['Q-reads']?.length !== undefined ? dbRows['Q-reads'] : null;
  const rows = [];
  const items = [...recovery.values()].filter(item => inWindow(item.detectedAt));
  for (const item of items) {
    const alert = trackingAlerts.get(item.itemId);
    const activeSubs = subs.filter(s => s.startedAt <= item.detectedAt && (s.endedAt || s.expiresAt || '9999') >= item.detectedAt);
    const perSub = deliveries
      ? deliveries.filter(d => d.item_id === item.itemId).map(d => ({ subscriptionId: d.subscription_id, surface: d.surface,
        deliveredAt: d.first_accepted_at || d.accepted_at, attempts: d.attempts, lastStatus: d.last_status,
        readAt: reads.find(r => r.item_id === item.itemId && r.position === d.subscription_id)?.read_at ?? null }))
      : (alert?.surfaces || []).map(s => ({ subscriptionId: s.subscriptionId, surface: s.surface, deliveredAt: s.deliveredAt, attempts: s.attempts,
        lastStatus: s.lastStatus, readAt: s.readAt }));
    for (const sub of activeSubs) if (!perSub.some(d => d.subscriptionId === sub.id)) perSub.push({ subscriptionId: sub.id, surface: sub.surface, deliveredAt: null, attempts: 0, lastStatus: null, readAt: null });
    if (!perSub.length) perSub.push({ subscriptionId: null, surface: 'none', deliveredAt: null, attempts: 0, lastStatus: null, readAt: null });
    const otherReads = reads ? reads.filter(r => r.item_id === item.itemId && !perSub.some(d => d.subscriptionId === r.position)) : alert?.otherReads || [];
    for (const d of perSub) {
      const seconds = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 100) / 10 : null);
      rows.push({
        kind: item.kind, itemId: item.itemId, project: item.project, cardId: item.cardId ?? null,
        occurredAt: item.occurredAt, detectedAt: item.detectedAt, surface: d.surface, subscriptionId: d.subscriptionId,
        deliveredAt: d.deliveredAt ?? null, attempts: d.attempts, lastStatus: d.lastStatus,
        readAt: d.readAt ?? null, unattributedReads: otherReads.map(r => `${r.surface}@${r.read_at ?? r.readAt}`),
        occurredToRead: seconds(item.occurredAt, d.readAt), agentStart: 'unknown',
        task: item.task ?? null, result: item.result, path: item.result === 'recovered' ? 'recovery' : item.result === 'completed' ? 'normal' : '-',
        reason: item.reason, renotified: item.renotified, ownerRemindedAt: item.ownerRemindedAt,
      });
    }
  }
  const surfaces = {};
  for (const row of rows) {
    const s = (surfaces[row.surface] ||= { events: 0, delivered: 0, readBack: 0, completed: 0, recovered: 0, open: 0, otherResults: 0 });
    s.events++;
    if (row.deliveredAt) s.delivered++;
    if (row.readAt) s.readBack++;
    if (row.result === 'completed') s.completed++;
    else if (row.result === 'recovered') s.recovered++;
    else if (row.result === 'open') s.open++;
    else s.otherResults++;
  }
  return { rows, perSurface: surfaces, denominator: items.length, recoveryTotals: api.recovery.totals ?? null };
}

function summarize(api, dbRows) {
  const by = (list, keyOf) => list.reduce((acc, row) => { const k = keyOf(row); acc[k] = (acc[k] || 0) + 1; return acc; }, {});
  return {
    activityByAction: by(api.activity, r => `${r.action} ${r.result ?? "-"}${r.surface ? ' ' + r.surface : ''}`),
    auditByAction: by(api.audit, r => r.action),
    exactlyOnce: dbRows ? Object.fromEntries(ZERO_ROW_CHECKS.map(name => [name, Array.isArray(dbRows[name]) ? dbRows[name].length : 'error'])) : 'needs --db',
    asks: (api.coordination.asks || []).map(a => ({ card: a.cardId, monitor: a.monitor, stage: a.stage })),
  };
}

function markdown(report) {
  const lines = [];
  const cell = v => (v === null || v === undefined || v === '' ? '—' : String(v).replace(/\|/g, '/'));
  lines.push(`# Evidence ${report.label}`, '', `Station ${report.station} · window ${report.window.from} → ${report.window.until} · agent ${report.agentId} · collected ${report.collectedAt}`, '');
  lines.push('Redacted: no tokens, credentials, hashes, card titles, message text, notes or chat text. "unknown" = not observable from Aigile.', '');
  lines.push('## Event ledger (denominator = every eligible event, delivered or not)', '');
  lines.push(`Eligible events: **${report.ledger.denominator}**. Recovery totals (server): \`${JSON.stringify(report.ledger.recoveryTotals)}\``, '');
  lines.push('| Surface | events | delivered | read back | completed (normal) | recovered | open | other |', '|---|---|---|---|---|---|---|---|');
  for (const [surface, s] of Object.entries(report.ledger.perSurface)) lines.push(`| ${surface} | ${s.events} | ${s.delivered} | ${s.readBack} | ${s.completed} | ${s.recovered} | ${s.open} | ${s.otherResults} |`);
  lines.push('', '| kind | item | card | occurred | detected | surface | delivered (HTTP) | read back | occurred→read s | agent start | task | result | path | reason | renotified | owner reminded |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of report.ledger.rows) {
    lines.push(`| ${cell(r.kind)} | ${cell(r.itemId)} | ${cell(r.cardId)} | ${cell(r.occurredAt)} | ${cell(r.detectedAt)} | ${cell(r.surface)} | ${cell(r.deliveredAt)} (${cell(r.lastStatus)}) | ${cell(r.readAt)} | ${cell(r.occurredToRead)} | ${r.agentStart} | ${cell(r.task)} | ${cell(r.result)} | ${cell(r.path)} | ${cell(r.reason)} | ${cell(r.renotified)} | ${cell(r.ownerRemindedAt)} |`);
  }
  lines.push('', '## Activity by action / result / surface', '', '| action result surface | n |', '|---|---|');
  for (const [k, n] of Object.entries(report.summary.activityByAction)) lines.push(`| ${cell(k)} | ${n} |`);
  lines.push('', '## Admin audit by action', '', '| action | n |', '|---|---|');
  for (const [k, n] of Object.entries(report.summary.auditByAction)) lines.push(`| ${cell(k)} | ${n} |`);
  lines.push('', '## Exactly-once checks (each must be 0)', '', '```json', JSON.stringify(report.summary.exactlyOnce, null, 2), '```');
  lines.push('', '## Coordination asks', '', '| card | monitor | stage |', '|---|---|---|');
  for (const a of report.summary.asks) lines.push(`| ${cell(a.card)} | ${cell(a.monitor)} | ${cell(a.stage)} |`);
  lines.push('', '## Subscriptions', '', '| id | surface | state | started | ended / reason | last status |', '|---|---|---|---|---|---|');
  for (const s of report.api.tracking.subscriptions || []) lines.push(`| ${cell(s.id)} | ${cell(s.surface)} | ${cell(s.state)} | ${cell(s.startedAt)} | ${cell(s.endedAt)} ${cell(s.endReason)} | ${cell(s.lastStatus)} |`);
  lines.push('', 'Full rows: `evidence.json` (keys `api`, `db`).', '');
  return lines.join('\n');
}

// Refuse to write output that contains anything secret-looking or private fixture content.
function scan(text) {
  const problems = [];
  const secrets = [/\bBearer\s+[\w-]{10,}/, /\bdv_[\w-]{20,}/, /\bsk-[\w-]{10,}/, /"h:[0-9a-f]{20,}/];
  for (const re of secrets) if (re.test(text)) problems.push(`secret pattern ${re}`);
  for (const p of Object.values(state.people || {})) if (p.password && text.includes(p.password)) problems.push('test-user password');
  for (const [name, value] of Object.entries(fixture.canaries || {})) if (value && text.includes(value)) problems.push(`fixture canary ${name}`);
  const admin = env('AIGILE_ADMIN_PASSWORD');
  if (admin && text.includes(admin)) problems.push('admin password');
  return problems;
}

async function main() {
  const api = await collectApi();
  const dbRows = flags.db ? await collectDb(flags.db) : null;
  const report = {
    label, station: base, agentId, window: { from, until }, collectedAt: new Date().toISOString(),
    fixture: fixture.projects ? { projects: fixture.projects, people: fixture.people, agents: fixture.agents,
      oldestBlocked: fixture.cards?.J?.oldestBlocked, contradictionCard: fixture.cards?.D?.contradictionCard } : null,
    ledger: ledger(api, dbRows), summary: summarize(api, dbRows),
    api: redact(api), db: dbRows ? redact(dbRows) : 'not collected (pass --db)',
  };
  const json = JSON.stringify(report, null, 2);
  const md = markdown(report);
  const problems = [...scan(json), ...scan(md)];
  if (problems.length) {
    console.error('[evidence] refusing to write, found:', [...new Set(problems)].join('; '));
    process.exit(3);
  }
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(outDir, 'evidence.json'), json);
  fs.writeFileSync(path.join(outDir, 'evidence.md'), md);
  console.error(`[evidence] wrote ${outDir}/evidence.{json,md}`);
  process.stdout.write(JSON.stringify({ outDir, events: report.ledger.denominator, perSurface: report.ledger.perSurface,
    exactlyOnce: report.summary.exactlyOnce, activity: report.api.activity.length, audit: report.api.audit.length }, null, 2) + '\n');
}

main().catch(error => {
  console.error("[evidence] failed:", error.message);
  process.exit(1);
});
