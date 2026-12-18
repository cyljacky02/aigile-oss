// Shared tasks across Web Work and a dot, through the ChatGPT MCP endpoint, the
// owner's HTTP API and two fake signed-webhook receivers on one OAuth connection:
// both subscriptions are reminded of the same block; reading in one surface never
// swallows the other's reminder; the task state is shared and only one result
// wins, including concurrent, retried, reconnected and restarted attempts;
// client hints only label the surface and never authorize or pick a read
// position; a local agent's inbox and memory are not consumed.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-shared-tasks-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const WORK_UA = 'openai-mcp/1.0.0 (Codex)', DOT_UA = 'openai-mcp/1.0.0';
const hookOf = name => {
  const key = randomBytes(32);
  return { key, delivery: { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/' + name, secret: 'whsec_' + key.toString('base64') } };
};
const work = hookOf('work'), dot = hookOf('dot');
const posts = [];
const status = { [work.delivery.url]: 200, [dot.delivery.url]: 200 };
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    posts.push({ destination, ...init });
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {}, { status: status[destination] });
  } };
let app, call;
const start = () => { app = createApp({ db, storage: dbStorage(db), docText: '', config }); call = appCaller(app); };
start();
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const settle = async () => { await app.flushBackground(); await app.flushBackground(); };
// The clock only moves forward, so every later timestamp stays consistent.
const realNow = Date.now;
let skew = 0;
const skip = ms => { skew += ms; Date.now = () => realNow() + skew; };
function signed(post) {
  const hook = post.destination === work.delivery.url ? work : dot;
  const headers = new Headers(post.headers);
  const mac = createHmac('sha256', hook.key).update([headers.get('webhook-id'), headers.get('webhook-timestamp'), post.body].join('.')).digest('base64');
  assert.equal(headers.get('webhook-signature'), 'v1,' + mac);
  return { to: hook === work ? 'work' : 'dot', body: JSON.parse(post.body), subscription: headers.get('X-MCP-Subscription-Id') };
}
const wakes = from => posts.slice(from).map(signed).filter(p => p.body.type !== 'verification');
const alertsTo = (list, to) => list.filter(w => w.to === to).flatMap(w => w.body.data.alerts.map(a => a.cardId));

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const devId = dev.participant.participantId;
  const membership = (id, projects) => api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects });
  await membership(ownerId, [A, B]);
  await membership(devId, [A, B]);
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const patch = async (token, id, fields) => {
    const current = await api(token, '/api/cards/' + id);
    return api(token, '/api/cards/' + id, 'PATCH', { version: current.version, ...fields });
  };
  const anchor = await card(owner.token, A, 'Anchor', { status: '進行中' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A, B] });
  const agentId = agent.participantId;
  // The owner's local agent has its own pending work in the same project.
  const local = await api(owner.token, '/api/my-ais', 'POST', { projects: [A], roleKey: 'PG', role: 'PG', name: 'Local', duties: 'x', style: 'x',
    autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
  await api(local.token, '/api/me/state', 'PUT', { backlog: [{ title: 'finish the report' }] });
  await api(owner.token, '/api/messages', 'POST', { project: A, requestId: 'ask-local', text: '[需確認] please check the build', recipientIds: [local.participantId] });
  const localView = async () => ({ count: (await api(local.token, '/api/notifications/count')).pending, state: (await api(local.token, '/api/me/state')).state });
  const localBefore = await localView();
  assert.ok(localBefore.count >= 1, 'the local agent has pending work');

  const tracking = () => api(owner.token, `/api/my-ais/${agentId}/secretary/tracking`);
  const activity = async () => (await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100`)).items;
  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const authorize = async scope => {
    const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A, cardId: anchor.cardId,
      query: new URLSearchParams({ ...params, scope, response_type: 'code', state: 'random',
        code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
    const code = new URL(consent.redirect).searchParams.get('code');
    return (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
      grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  };
  let token = await authorize('cards.read events.subscribe');
  // One OAuth connection, two execution surfaces told apart only by client hints.
  let rpcId = 0;
  const rpc = async (method, p, { ua, session, bearer = token } = {}) => {
    const body = { jsonrpc: '2.0', id: ++rpcId, method, params: session ? { ...p, _meta: { 'openai/session': session } } : p };
    const res = await app(new Request('http://localhost' + endpoint, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + bearer, ...(ua ? { 'User-Agent': ua } : {}) } }), 'http://localhost');
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  const tool = async (name, args, hints) => {
    const out = await rpc('tools/call', { name, arguments: args }, hints);
    if (out.error) return { error: out.error };
    return out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  };
  const W = { ua: WORK_UA, session: 'work-run-1' }, D = { ua: DOT_UA, session: 'dot-run-1' };
  const subscribe = (hook, hints, bearer = token) => rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: hook.delivery }, { ...hints, bearer });
  const workSub = (await subscribe(work, { ua: WORK_UA })).result;
  const dotSub = (await subscribe(dot, { ua: DOT_UA })).result;
  assert.ok(workSub.id && dotSub.id && workSub.id !== dotSub.id);
  let view = await tracking();
  assert.deepEqual(view.subscriptions.map(s => [s.id, s.surface]).sort(), [[workSub.id, 'work'], [dotSub.id, 'dot']].sort());
  const update = (tool => tool)((await rpc('tools/list', {}, W)).result.tools.find(t => t.name === 'aigile_blocked_card_update'));
  assert.ok(update, 'the task tool rides on the tracking scope');
  assert.equal(update.annotations.readOnlyHint, false);
  assert.equal(update.annotations.idempotentHint, true);
  console.log('Shared tasks: Web Work and a dot subscribe on one connection, labelled by client hints');

  // A block reminds both surfaces, each on its own subscription.
  let mark = posts.length;
  const first = await card(dev.token, A, 'Payments API', { status: '受阻', blocker: 'Waiting for key', waitForId: ownerId });
  await settle();
  let woke = wakes(mark);
  assert.deepEqual(woke.map(w => w.to).sort(), ['dot', 'work']);
  assert.deepEqual(woke.map(w => w.subscription).sort(), [workSub.id, dotSub.id].sort());
  assert.equal(new Set(woke.map(w => w.body.eventId)).size, 2, 'each surface gets its own event');
  const firstAlert = woke[0].body.data.alerts[0].alertId;
  assert.ok(woke.every(w => w.body.data.alerts[0].alertId === firstAlert), 'one shared task behind both reminders');
  const eventOf = to => woke.find(w => w.to === to).body.eventId;
  const workEvent = eventOf('work'), dotEvent = eventOf('dot');
  console.log('Shared tasks: one block reminds both surfaces with the same task');

  // Web reads it; the dot still sees an unhandled task as new, and later reads are not new.
  const blockedOf = (out, cardId) => out.blocked.find(b => b.cardId === cardId);
  let webRead = await tool('aigile_blocked_cards', { eventId: workEvent }, W);
  let item = blockedOf(webRead, first.cardId);
  assert.equal(item.new, true);
  assert.equal(item.delivery, 'delivered');
  assert.deepEqual([item.task.state, item.task.version], ['pending', 0]);
  assert.deepEqual(webRead.reader, { surface: 'work', source: 'background', position: 'subscription' });
  let dotRead = await tool('aigile_blocked_cards', { eventId: dotEvent }, D);
  item = blockedOf(dotRead, first.cardId);
  assert.equal(item.new, true, 'a Web read does not swallow the dot\'s reminder');
  assert.equal(item.task.state, 'pending');
  assert.deepEqual(dotRead.reader, { surface: 'dot', source: 'background', position: 'subscription' });
  assert.equal(blockedOf(await tool('aigile_blocked_cards', { eventId: workEvent }, W), first.cardId).new, false);
  view = await tracking();
  let shown = view.alerts.find(a => a.alertId === firstAlert);
  assert.deepEqual(shown.surfaces.map(s => [s.surface, s.delivery, !!s.readAt]).sort(), [['dot', 'notified', true], ['work', 'notified', true]]);
  assert.equal(shown.task.state, 'pending', 'reading and notification are not handling');

  // A delivery that failed on the dot is retried even after Web read the task.
  status[dot.delivery.url] = 500;
  mark = posts.length;
  const second = await card(dev.token, A, 'Design review', { status: '受阻', blocker: 'Designer away' });
  await settle();
  assert.deepEqual(alertsTo(wakes(mark), 'work'), [second.cardId]);
  webRead = await tool('aigile_blocked_cards', {}, W);
  const secondAlert = blockedOf(webRead, second.cardId).alertId;
  await settle();
  shown = (await tracking()).alerts.find(a => a.alertId === secondAlert);
  assert.deepEqual(shown.surfaces.map(s => [s.surface, s.delivery]).sort(), [['dot', 'failed'], ['work', 'notified']]);
  status[dot.delivery.url] = 200;
  mark = posts.length;
  skip(61_000); // A refused callback is retried once its backoff has passed.
  await app.runScheduled();
  await settle();
  woke = wakes(mark);
  assert.deepEqual(alertsTo(woke, 'dot'), [second.cardId], 'Web reading does not cancel the dot reminder');
  assert.deepEqual(alertsTo(woke, 'work'), [], 'the Web reminder is not repeated');
  console.log('Shared tasks: reads and deliveries are kept per surface; a Web read never swallows a dot task');

  // The dot claims the first task, the owner's decision is awaited, and Web records the result; both see it.
  // Calls carry the wake-up's eventId, which is what ties them to a subscription.
  const claim = await tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'in_progress', taskVersion: 0, eventId: dotEvent }, D);
  assert.deepEqual([claim.task.state, claim.task.version, claim.task.surface, claim.duplicate], ['in_progress', 1, 'dot', false]);
  item = blockedOf(await tool('aigile_blocked_cards', {}, W), first.cardId);
  assert.deepEqual([item.task.state, item.task.surface], ['in_progress', 'dot'], 'Web sees the dot is handling it');
  const stale = await tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'in_progress', taskVersion: 0 }, W);
  assert.equal(stale.error.code, 'TASK_CHANGED');
  assert.deepEqual([stale.error.task.state, stale.error.task.surface], ['in_progress', 'dot']);
  const waiting = await tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'awaiting_owner', taskVersion: 1,
    note: 'Asked the owner whether to buy a key', eventId: dotEvent }, D);
  assert.equal(waiting.task.state, 'awaiting_owner');
  const done = await tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'completed', taskVersion: 2,
    note: 'Owner will buy the key today' }, W);
  assert.deepEqual([done.task.state, done.task.surface, done.task.note], ['completed', 'work', 'Owner will buy the key today']);
  for (const [hints, eventId] of [[W, workEvent], [D, dotEvent]]) {
    item = blockedOf(await tool('aigile_blocked_cards', { eventId }, hints), first.cardId);
    assert.deepEqual([item.task.state, item.task.surface, item.task.note], ['completed', 'work', 'Owner will buy the key today']);
  }
  shown = (await tracking()).alerts.find(a => a.alertId === firstAlert);
  assert.deepEqual([shown.task.state, shown.task.surface], ['completed', 'work']);
  const states = (await tracking()).alerts.map(a => a.task.state);
  assert.ok(states.includes('pending') && states.includes('completed'), 'read, notified, waiting for the owner and done stay distinct');
  console.log('Shared tasks: a claim, an owner decision and a completion are shared; both surfaces see one result');

  // Both surfaces finish the same task at once: one valid result, both attempts traceable.
  const third = blockedOf(webRead, second.cardId);
  const [a1, a2] = await Promise.all([
    tool('aigile_blocked_card_update', { alertId: third.alertId, state: 'completed', taskVersion: 0, note: 'from Web', eventId: workEvent }, W),
    tool('aigile_blocked_card_update', { alertId: third.alertId, state: 'completed', taskVersion: 0, note: 'from dot', eventId: dotEvent }, D),
  ]);
  assert.deepEqual([a1, a2].map(r => r.duplicate).sort(), [false, true], 'exactly one write wins');
  assert.equal(a1.task.version, 1);
  assert.deepEqual(a1.task, a2.task, 'the loser is told the winning result');
  const [b1, b2] = await Promise.all([
    tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'failed', taskVersion: 3 }, W),
    tool('aigile_blocked_card_update', { alertId: firstAlert, state: 'failed', taskVersion: 3 }, D),
  ]);
  assert.deepEqual([b1.error?.code, b2.error?.code], ['TASK_CLOSED', 'TASK_CLOSED'], 'a closed task keeps its result');
  let log = (await activity()).filter(e => e.action === 'secretary.tracking.task' && e.workId === third.alertId);
  assert.deepEqual(log.map(e => [e.result, e.surface]).sort(), [['allowed', a1.duplicate ? 'dot' : 'work'], ['duplicate', a1.duplicate ? 'work' : 'dot']].sort());
  assert.ok(log.every(e => e.source === 'unknown' || e.source === 'background'));
  console.log('Shared tasks: concurrent finishes leave one result and both attempts in the activity log');

  // A restart and a retried request do not submit the work again.
  start();
  const retried = await tool('aigile_blocked_card_update', { alertId: third.alertId, state: 'completed', taskVersion: 0, note: 'from Web' }, W);
  assert.equal(retried.duplicate, true);
  assert.equal(retried.task.version, 1);
  // Finished tasks are not reminded again, even to a surface that missed them.
  mark = posts.length;
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).length, 0);
  console.log('Shared tasks: retries after a restart are absorbed');

  // Hints label but never authorize or move a subscription's read position.
  mark = posts.length;
  const fourth = await card(dev.token, B, 'Vendor contract', { status: '受阻', blocker: 'Legal review' });
  await settle();
  const fourthWake = wakes(mark);
  assert.deepEqual(fourthWake.map(w => w.to).sort(), ['dot', 'work']);
  const fourthAlert = fourthWake[0].body.data.alerts[0].alertId;
  const spoofed = await tool('aigile_blocked_cards', { eventId: 'evt-made-up' }, { ua: WORK_UA });
  assert.deepEqual(spoofed.reader, { surface: 'work', source: 'unknown', position: 'unattributed' });
  const unknown = await tool('aigile_blocked_cards', {}, {});
  assert.deepEqual(unknown.reader, { surface: 'unknown', source: 'unknown', position: 'unattributed' });
  assert.equal(blockedOf(unknown, fourth.cardId).new, false, 'unattributed reads share one independent position');
  assert.equal(blockedOf(await tool('aigile_blocked_cards', {}, { session: 'web-chat-7' }), fourth.cardId).new, true, 'each session reads on its own');
  shown = (await tracking()).alerts.find(a => a.alertId === fourthAlert);
  assert.deepEqual(shown.surfaces.map(s => [s.surface, s.readAt]).sort(), [['dot', null], ['work', null]],
    'a hint-only read never marks a subscription as read');
  assert.ok(shown.otherReads.some(r => r.surface === 'work') && shown.otherReads.some(r => r.surface === 'unknown'));
  const dotEventId = fourthWake.find(w => w.to === 'dot').body.eventId;
  const crossed = await tool('aigile_blocked_cards', { eventId: dotEventId }, { ua: WORK_UA });
  assert.deepEqual(crossed.reader, { surface: 'dot', source: 'background', position: 'subscription' }, 'the server-issued event decides the position');
  const revoked = await rpc('tools/call', { name: 'aigile_blocked_cards', arguments: { eventId: dotEventId } }, { ...W, bearer: 'x'.repeat(43) });
  assert.equal(revoked.status, 401, 'hints never stand in for the OAuth grant');
  console.log('Shared tasks: unknown sources keep independent read positions and never authorize');

  // Delegation, pause and sharing limits apply to task results too.
  const delegate = overrides => api(owner.token, `/api/my-ais/${agentId}/secretary`, 'PUT', { preset: 'Observer', projects: [A, B], overrides });
  await delegate({});
  const observer = await tool('aigile_blocked_card_update', { alertId: fourthAlert, state: 'in_progress', taskVersion: 0 }, W);
  assert.equal(observer.task.state, 'in_progress', 'monitoring is enough to record task progress');
  await delegate({ [B]: { preset: 'Custom', actions: ['read', 'summary'] } });
  const refused = await tool('aigile_blocked_card_update', { alertId: fourthAlert, state: 'completed', taskVersion: 1 }, W);
  assert.equal(refused.error.code, 'ACCESS_DENIED');
  assert.ok(!JSON.stringify(refused).includes('Vendor contract'));
  await delegate({});
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/pause`, 'POST', {});
  mark = posts.length;
  const fifth = await card(dev.token, A, 'Paused block', { status: '受阻', blocker: 'Holiday' });
  await settle();
  assert.equal(wakes(mark).length, 0);
  const paused = await tool('aigile_blocked_card_update', { alertId: third.alertId, state: 'completed', taskVersion: 1 }, D);
  assert.ok(paused.error, 'a paused secretary records nothing');
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/resume`, 'POST', {});
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects'] });
  const unshared = await tool('aigile_blocked_card_update', { alertId: third.alertId, state: 'completed', taskVersion: 1 }, D);
  assert.ok(unshared.error, 'no task result while cards may not leave Aigile');
  assert.ok(!JSON.stringify(unshared).includes('Design review'));
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents'] });
  log = await activity();
  assert.ok(log.some(e => e.action === 'secretary.tracking.task' && e.result === 'refused' && e.surface === 'work'));
  console.log('Shared tasks: delegation, pause and sharing limits apply to task results');

  // Reconnecting keeps the shared task state; only open tasks are reminded on the new subscription.
  // Finish the scan triggered by restoring sharing before replacing the grant.
  // Otherwise the old subscription can deliver after mark, or disappear before
  // the paused block has even become a tracked task.
  await settle();
  assert.deepEqual(alertsTo(wakes(mark), 'work'), [fifth.cardId], 'the original subscription receives the resumed task once');
  const oldToken = token;
  token = await authorize('cards.read events.subscribe');
  assert.equal((await rpc('tools/call', { name: 'aigile_blocked_cards', arguments: {} }, { ...W, bearer: oldToken })).status, 401);
  mark = posts.length;
  const workAgain = (await subscribe(work, { ua: WORK_UA })).result;
  assert.notEqual(workAgain.id, workSub.id);
  await app.runScheduled();
  await settle();
  woke = wakes(mark);
  assert.ok(woke.every(w => w.subscription === workAgain.id), 'only the reconnected subscription may deliver');
  assert.deepEqual(alertsTo(woke, 'work'), [fifth.cardId], 'only the open task is reminded again; finished and claimed ones are not');
  const afterReconnect = await tool('aigile_blocked_cards', {}, W);
  assert.equal(blockedOf(afterReconnect, first.cardId).task.state, 'completed');
  assert.equal(blockedOf(afterReconnect, fifth.cardId).task.state, 'pending');
  assert.equal(blockedOf(afterReconnect, fourth.cardId), undefined, 'a task whose monitoring was revoked does not come back');
  console.log('Shared tasks: reconnecting keeps results and reminds only open tasks');

  // A standing-rule run wakes both surfaces; the second result is not a second valid result.
  const rules = `/api/my-ais/${agentId}/secretary/rules`;
  const dotAgain = (await subscribe(dot, { ua: DOT_UA })).result;
  assert.ok(dotAgain.id);
  token = await authorize('cards.read events.subscribe cards.write');
  const w2 = (await subscribe(work, { ua: WORK_UA })).result, d2 = (await subscribe(dot, { ua: DOT_UA })).result;
  assert.ok(w2.id && d2.id);
  const watch = { project: A, name: 'Blocked watch', trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked',
    notify: ['agent'], timeoutMinutes: 30, timezone: 'Asia/Taipei' };
  const preview = await api(owner.token, rules + '/preview', 'POST', watch);
  await api(owner.token, rules, 'POST', { ...watch, previewId: preview.previewId });
  await card(dev.token, A, 'Rule block', { status: '受阻', blocker: 'Spec missing' });
  await settle();
  mark = posts.length;
  await app.runRules({ now: Date.now() + 60_000 });
  await app.runRules({ now: Date.now() + 120_000 });
  await settle();
  const runWakes = wakes(mark).filter(w => w.body.data.ruleRuns.length);
  assert.deepEqual(runWakes.map(w => w.to).sort(), ['dot', 'work'], 'both surfaces are told about the run');
  const runId = runWakes[0].body.data.ruleRuns[0].runId;
  const [r1, r2] = await Promise.all([
    tool('aigile_rule_run_complete', { runId, outcome: 'done' }, W),
    tool('aigile_rule_run_complete', { runId, outcome: 'done' }, D),
  ]);
  assert.deepEqual([!!r1.duplicate, !!r2.duplicate].sort(), [false, true]);
  const other = await tool('aigile_rule_run_complete', { runId, outcome: 'failed' }, D);
  assert.equal(other.error.code, 'RUN_CLOSED');
  assert.equal(other.error.state, 'completed');
  assert.match(other.error.message, /already recorded/);
  log = (await activity()).filter(e => e.action === 'secretary.rule.result');
  assert.deepEqual(log.map(e => e.result).sort(), ['allowed', 'duplicate', 'refused']);
  assert.ok(log.some(e => e.surface === 'work') && log.some(e => e.surface === 'unknown' || e.surface === 'dot'));
  mark = posts.length;
  await app.runRules({ now: Date.now() + 180_000 });
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).filter(w => w.body.data.ruleRuns.length).length, 0, 'a finished run is not reminded again');
  console.log('Shared tasks: rule runs remind both surfaces and accept one result');

  // The local agent's pending work and memory were never consumed.
  assert.deepEqual(await localView(), localBefore);
  const text = JSON.stringify((await api(admin.token, '/api/audit-log')).items);
  for (const secret of [work.delivery.secret, dot.delivery.secret, work.delivery.url, 'work-run-1', 'dot-run-1', 'web-chat-7']) assert.ok(!text.includes(secret), secret);
  console.log('Shared tasks: local agent work untouched; logs hold no callbacks, secrets or session hints');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
