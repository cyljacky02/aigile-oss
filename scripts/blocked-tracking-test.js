// Blocked-card tracking for the ChatGPT secretary, through the MCP endpoint, the
// owner's HTTP API and a fake signed-webhook receiver: a member blocks a card that
// never mentions the secretary; Aigile wakes the tracked subscription with only the
// card number, reason, who it waits for and the time; the secretary re-reads the
// latest state with or without the payload; resolved cards are no longer chased;
// unauthorized projects, revocation, disconnect and an owner stop end deliveries;
// a restart keeps active tracking.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-blocked-tracking-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const hook = 'https://connectors.api.openai.com/hooks/dot';
const key = randomBytes(32);
const delivery = { mode: 'webhook', url: hook, secret: 'whsec_' + key.toString('base64') };
const posts = [];
let callbackStatus = 200;
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    posts.push({ destination, ...init });
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {}, { status: callbackStatus });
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
function signed(post) {
  const headers = new Headers(post.headers);
  const mac = createHmac('sha256', key).update([headers.get('webhook-id'), headers.get('webhook-timestamp'), post.body].join('.')).digest('base64');
  assert.equal(headers.get('webhook-signature'), 'v1,' + mac);
  assert.equal(post.destination, hook);
  return { body: JSON.parse(post.body), subscription: headers.get('X-MCP-Subscription-Id') };
}
const wakes = from => posts.slice(from).map(signed).filter(p => p.body.type !== 'verification');

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const devId = dev.participant.participantId;
  const C = (await api(admin.token, '/api/projects', 'POST', { name: 'Hidden Lab', visibility: 'private' })).id;
  const membership = (id, projects) => api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects });
  await membership(ownerId, [A, B]);
  await membership(devId, [A, B, C]);
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const patch = async (token, id, fields) => {
    const current = await api(token, '/api/cards/' + id);
    return api(token, '/api/cards/' + id, 'PATCH', { version: current.version, ...fields });
  };
  const anchor = await card(owner.token, A, 'Anchor', { status: '進行中' });
  const before = await card(dev.token, A, 'Blocked before tracking', { status: '受阻', blocker: 'Old blocker' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [A, B] });
  const agentId = agent.participantId;
  const tracking = () => api(owner.token, `/api/my-ais/${agentId}/secretary/tracking`);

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

  // Read-only connections cannot see or subscribe to tracking.
  let token = await authorize('cards.read');
  const rpc = async (method, p, bearer = token) => (await call(bearer, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p })).body;
  assert.ok(!(await rpc('tools/list')).result.tools.some(t => t.name === 'aigile_blocked_cards'));
  assert.ok((await rpc('tools/call', { name: 'aigile_blocked_cards', arguments: {} })).error);
  assert.equal((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery })).error, 'insufficient_scope');
  const external = async () => (await api(owner.token, '/api/my-ais')).items.find(i => i.participantId === agentId).external;
  const readiness = async () => {
    const info = await external();
    assert.equal(info.connection, 'connected', 'callback trouble never disconnects lookups');
    const { ready, reason, detail } = info.eventTracking;
    return { ready, reason, detail };
  };
  assert.deepEqual(await readiness(), { ready: false, reason: 'scope_missing', detail: null });
  const view0 = await tracking();
  assert.equal(view0.query.available, true, 'query capability is shown on its own');
  assert.equal(view0.tracking.available, false, 'tracking needs the events scope');
  assert.deepEqual(view0.subscriptions, []);

  token = await authorize('cards.read events.subscribe');
  const events = (await rpc('events/list')).result.events;
  const definition = events.find(e => e.name === 'aigile.blocked_cards');
  assert.ok(definition, 'blocked-card tracking is discoverable');
  assert.deepEqual(definition.delivery, ['webhook']);
  assert.ok(definition.description.includes('aigile_blocked_cards'), 'the event tells the runner to re-read state');
  const readTool = (await rpc('tools/list')).result.tools.find(t => t.name === 'aigile_blocked_cards');
  assert.ok(readTool);
  assert.equal(readTool.annotations.readOnlyHint, true);
  const subscribe = (args = {}, extra = {}, bearer = token) =>
    rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: args, delivery, ...extra }, bearer);

  // Only delegated, shareable projects can be chosen; others are refused without detail.
  for (const bad of [[C], ['nope'], [A, C]]) assert.equal((await subscribe({ projects: bad })).error.code, -32001);
  assert.equal((await subscribe({ projects: [A], channel: 'dot' })).error.code, -32602);
  assert.equal(posts.length, 0, 'refused subscriptions never contact the callback');
  assert.deepEqual(await readiness(), { ready: false, reason: 'never_verified', detail: null });
  callbackStatus = 500;
  assert.equal((await subscribe({}, { ttlMs: 600000 })).error.code, -32015);
  callbackStatus = 200;
  assert.deepEqual(await readiness(), { ready: false, reason: 'verification_failed', detail: 'challenge_failed' });
  const sub = (await subscribe({}, { ttlMs: 600000 })).result;
  assert.ok(sub.id && Date.parse(sub.refreshBefore) > Date.now() + 590000);
  assert.equal(signed(posts.at(-1)).body.type, 'verification');
  assert.equal(signed(posts.at(-1)).subscription, sub.id);
  const renewed = (await subscribe({}, { ttlMs: 900000 })).result;
  assert.equal(renewed.id, sub.id, 'renewal keeps the subscription');
  assert.ok(Date.parse(renewed.refreshBefore) > Date.parse(sub.refreshBefore));
  let view = await tracking();
  assert.equal(view.tracking.available, true);
  assert.deepEqual(view.subscriptions.map(s => [s.id, s.state, s.projects]), [[sub.id, 'active', [A, B]]]);
  assert.equal(view.subscriptions[0].refreshBefore, renewed.refreshBefore);
  assert.deepEqual(await readiness(), { ready: true, reason: null, detail: null });
  console.log('Tracking: choose delegated projects, refuse others, verify the callback and renew in place');

  // Another member blocks a card that names nobody; only that new block wakes the secretary.
  let mark = posts.length;
  const stuck = await card(dev.token, A, 'Integrate payments', { status: '進行中' });
  await settle();
  assert.equal(wakes(mark).length, 0, 'unblocked work and blocks from before tracking do not wake');
  await patch(dev.token, stuck.cardId, { status: '受阻', blocker: 'Waiting for API key', waitForId: ownerId });
  await card(dev.token, C, 'Secret block', { status: '受阻', blocker: 'Classified' });
  await settle();
  let woke = wakes(mark);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].subscription, sub.id);
  const wake = woke[0].body;
  assert.equal(wake.name, 'aigile.blocked_cards');
  assert.deepEqual(Object.keys(wake.data).sort(), ['alerts', 'more', 'ruleRuns']);
  assert.deepEqual(wake.data.ruleRuns, []);
  assert.equal(wake.data.alerts.length, 1);
  const alert = wake.data.alerts[0];
  assert.deepEqual(Object.keys(alert).sort(), ['alertId', 'blockedAt', 'cardId', 'project', 'reason', 'waitingFor']);
  assert.equal(alert.cardId, stuck.cardId);
  assert.equal(alert.project, A);
  assert.equal(alert.reason, 'Waiting for API key');
  assert.deepEqual(alert.waitingFor, { id: ownerId, name: 'Owner' });
  assert.ok(Math.abs(Date.parse(alert.blockedAt) - Date.now()) < 10000);
  const text = JSON.stringify(posts);
  for (const hidden of [C, 'Hidden Lab', 'Secret block', 'Classified', 'Integrate payments', before.cardId]) assert.ok(!text.includes(hidden), hidden);
  console.log('Tracking: an unnamed block wakes with only card number, reason, who it waits for and when');

  // Repeats of the same block are merged; a successful callback is not processing.
  mark = posts.length;
  await patch(dev.token, stuck.cardId, { blocker: 'Waiting for API key from vendor' });
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).length, 0, 'the same block is reminded once');
  view = await tracking();
  const delivered = view.alerts.find(a => a.alertId === alert.alertId);
  assert.equal(delivered.state, 'delivered');
  assert.equal(delivered.readAt, null);
  assert.equal(delivered.cardId, stuck.cardId);

  // The secretary re-reads the latest state without the event payload.
  const read = async (args = {}, bearer = token) => {
    const out = await rpc('tools/call', { name: 'aigile_blocked_cards', arguments: args }, bearer);
    assert.ok(!out.error, JSON.stringify(out.error));
    return JSON.parse(out.result.content[0].text);
  };
  await api(dev.token, '/api/messages', 'POST', { project: A, cardId: stuck.cardId, text: 'Vendor promised the key tomorrow', requestId: 'm1' });
  const latest = await read();
  assert.deepEqual(latest.trackedProjects, [A, B]);
  assert.equal(latest.blocked.length, 1);
  const [item] = latest.blocked;
  assert.equal(item.alertId, alert.alertId);
  assert.equal(item.cardId, stuck.cardId);
  assert.equal(item.title, 'Integrate payments');
  assert.equal(item.reason, 'Waiting for API key from vendor', 'the read returns the latest state, not the event');
  assert.deepEqual(item.waitingFor, { id: ownerId, name: 'Owner' });
  assert.equal(item.blockedBy.id, devId);
  assert.ok(item.messages.some(m => m.text === 'Vendor promised the key tomorrow'));
  assert.ok(!JSON.stringify(latest).includes('Classified'));
  view = await tracking();
  const processed = view.alerts.find(a => a.alertId === alert.alertId);
  assert.equal(processed.state, 'processed');
  assert.ok(processed.readAt && processed.acceptedAt, 'delivery and processing are recorded separately');
  const activity = await api(owner.token, `/api/my-ais/${agentId}/secretary/activity`);
  assert.ok(activity.items.some(e => e.action === 'secretary.tracking.read' && e.result === 'allowed'));
  assert.ok(activity.items.some(e => e.action === 'secretary.tracking.deliver' && e.result === 'allowed'));
  assert.ok(!JSON.stringify(activity).includes(delivery.secret) && !JSON.stringify(activity).includes(hook));
  console.log('Tracking: repeated reminders merge; the read tool returns the latest state with or without the payload');

  // A block resolved before delivery is never chased; a resolved card leaves the list.
  callbackStatus = 500;
  mark = posts.length;
  const flaky = await card(dev.token, A, 'Flaky dependency', { status: '受阻', blocker: 'CI is red' });
  await settle();
  assert.equal(wakes(mark).length, 1);
  assert.equal((await tracking()).alerts.find(a => a.cardId === flaky.cardId).state, 'failed');
  await patch(dev.token, flaky.cardId, { status: '進行中', blocker: '' });
  callbackStatus = 200;
  mark = posts.length;
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).length, 0, 'a resolved block is not retried');
  assert.equal((await tracking()).alerts.find(a => a.cardId === flaky.cardId).state, 'resolved');
  await patch(dev.token, stuck.cardId, { status: '進行中', blocker: '' });
  const after = await read();
  assert.deepEqual(after.blocked, []);
  assert.ok(after.resolved.some(r => r.cardId === stuck.cardId && r.status === '進行中' && r.stopChasing === true));
  console.log('Tracking: resolved blocks stop chasing, including failed deliveries');

  // A refused callback is retried only after a growing backoff: further writes and
  // scheduled scans before then re-post nothing and use up no attempts.
  const realNow = Date.now, t0 = realNow();
  const at = ms => { Date.now = () => t0 + ms; };
  try {
    callbackStatus = 500;
    mark = posts.length;
    const outage = await card(dev.token, A, 'Outage block', { status: '受阻', blocker: 'Receiver down' });
    await settle();
    assert.equal(wakes(mark).length, 1);
    const outageAlert = wakes(mark)[0].body.data.alerts[0].alertId;
    const surfaceOf = async () => (await tracking()).alerts.find(a => a.alertId === outageAlert).surfaces[0];
    mark = posts.length;
    await patch(owner.token, anchor.cardId, { title: 'Anchor touched' });
    await app.runScheduled();
    await settle();
    assert.equal(wakes(mark).length, 0, 'a failed callback is not re-posted by the next write or scan');
    let failed = await surfaceOf();
    assert.deepEqual([failed.delivery, failed.attempts, failed.lastStatus], ['failed', 1, 500]);
    assert.ok(Date.parse(failed.retryAt) >= t0 + 55_000, 'the next attempt waits for the backoff');
    assert.deepEqual(await readiness(), { ready: false, reason: 'outbound_refused', detail: 500 });
    at(30_000);
    await app.runScheduled();
    await settle();
    assert.equal(wakes(mark).length, 0, 'no retry before the backoff ends');
    at(65_000);
    await app.runScheduled();
    await patch(owner.token, anchor.cardId, { title: 'Anchor touched again' });
    await settle();
    assert.deepEqual(wakes(mark).map(w => w.body.data.alerts.map(a => a.alertId)), [[outageAlert]], 'retried once after the backoff');
    failed = await surfaceOf();
    assert.deepEqual([failed.delivery, failed.attempts], ['failed', 2]);
    mark = posts.length;
    at(150_000);
    await app.runScheduled();
    await settle();
    assert.equal(wakes(mark).length, 0, 'the backoff grows with each failed attempt');
    callbackStatus = 200;
    at(200_000);
    await app.runScheduled();
    await settle();
    assert.deepEqual(wakes(mark).map(w => w.body.data.alerts.map(a => a.alertId)), [[outageAlert]]);
    const recovered = await surfaceOf();
    assert.deepEqual([recovered.delivery, recovered.attempts, recovered.retryAt], ['notified', 3, null]);
    assert.deepEqual(await readiness(), { ready: true, reason: null, detail: null }, 'an accepted delivery makes tracking ready again');
    await patch(dev.token, outage.cardId, { status: '進行中', blocker: '' });
    await settle();
  } finally {
    Date.now = realNow;
    callbackStatus = 200;
  }
  console.log('Tracking: a refused callback backs off before each retry instead of re-posting at once');

  // A restart keeps active tracking; a new block after it, and a repeat block, wake again.
  start();
  mark = posts.length;
  await patch(dev.token, stuck.cardId, { status: '受阻', blocker: 'Key revoked' });
  await settle();
  woke = wakes(mark);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].body.data.alerts[0].cardId, stuck.cardId);
  assert.notEqual(woke[0].body.data.alerts[0].alertId, alert.alertId, 'a new block is a new reminder');
  console.log('Tracking: restart keeps the subscription; a re-block is a new reminder');

  // A tighter sharing policy withholds the project; nothing leaves until cards may be shared again.
  const categories = list => api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: list });
  await categories(['projects']);
  mark = posts.length;
  const withheld = await card(dev.token, A, 'Withheld block', { status: '受阻', blocker: 'Confidential reason' });
  await settle();
  assert.equal(wakes(mark).length, 0);
  const hiddenRead = await rpc('tools/call', { name: 'aigile_blocked_cards', arguments: {} });
  assert.ok(hiddenRead.error, 'the connection reads nothing while cards may not be shared');
  assert.ok(!JSON.stringify(hiddenRead).includes('Confidential reason'));
  assert.equal((await tracking()).subscriptions[0].state, 'active', 'a sharing limit withholds without ending tracking');
  await categories(['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents']);
  await app.runScheduled();
  await settle();
  const late = wakes(mark);
  assert.deepEqual(late.map(w => w.body.data.alerts.map(a => a.cardId)), [[withheld.cardId]]);
  const withPayload = await read({ eventId: late[0].body.eventId });
  assert.ok(withPayload.blocked.some(b => b.cardId === withheld.cardId && b.delivery === 'delivered'));
  const reads = (await api(admin.token, '/api/audit-log')).items.filter(e => e.action === 'chatgpt.tracking.read');
  assert.deepEqual(reads.slice(0, 2).map(e => e.detail.signal), ['matched', 'absent']);
  console.log('Tracking: sharing limits withhold delivery and reads; the read records whether the payload arrived');

  // Pausing withholds delivery without ending tracking; resuming delivers.
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/pause`, 'POST', {});
  mark = posts.length;
  const paused = await card(dev.token, A, 'Paused block', { status: '受阻', blocker: 'Holiday' });
  await settle();
  assert.equal(wakes(mark).length, 0);
  assert.equal((await tracking()).subscriptions[0].state, 'active');
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/resume`, 'POST', {});
  await app.runScheduled();
  await settle();
  assert.deepEqual(wakes(mark).map(w => w.body.data.alerts[0].cardId), [paused.cardId]);

  // Revoking monitoring for one project stops it at once and is not restored with the role.
  const delegate = overrides => api(owner.token, `/api/my-ais/${agentId}/secretary`, 'PUT', { preset: 'Assistant', projects: [A, B], overrides });
  await delegate({ [B]: { preset: 'Custom', actions: ['read', 'summary'] } });
  mark = posts.length;
  await card(dev.token, B, 'Beta block', { status: '受阻', blocker: 'Budget' });
  await settle();
  assert.equal(wakes(mark).length, 0, 'a project without monitoring is not delivered');
  assert.deepEqual((await tracking()).subscriptions[0].projects, [A]);
  await delegate({});
  assert.equal((await subscribe()).result.id, sub.id);
  assert.deepEqual((await tracking()).subscriptions[0].projects, [A], 'a renewal keeps the narrowed projects');
  await card(dev.token, B, 'Beta block again', { status: '受阻', blocker: 'Budget' });
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).length, 0, 'restoring the delegation does not revive tracking');
  console.log('Tracking: pause withholds, per-project revocation ends that project for good');

  // A standing rule's run left for the agent wakes the same subscription once; the runner lists it with the rule tools.
  const rules = `/api/my-ais/${agentId}/secretary/rules`;
  const watch = { project: A, name: 'Blocked watch', trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked',
    notify: ['agent'], timeoutMinutes: 30, timezone: 'Asia/Taipei' };
  const preview = await api(owner.token, rules + '/preview', 'POST', watch);
  await api(owner.token, rules, 'POST', { ...watch, previewId: preview.previewId });
  mark = posts.length;
  const ruled = await card(dev.token, A, 'Rule block', { status: '受阻', blocker: 'Spec missing' });
  await settle();
  await app.runRules({ now: Date.now() + 60_000 });
  await app.runRules({ now: Date.now() + 120_000 });
  await settle();
  woke = wakes(mark);
  assert.deepEqual(woke.map(w => [w.body.data.alerts.map(a => a.cardId), w.body.data.ruleRuns.length]), [[[ruled.cardId], 0], [[], 1]]);
  const runs = (await rpc('tools/call', { name: 'aigile_rule_runs', arguments: {} })).result.structuredContent.items;
  assert.deepEqual(runs.map(r => r.runId), [woke[1].body.data.ruleRuns[0].runId]);
  assert.deepEqual(Object.keys(woke[1].body.data.ruleRuns[0]), ['runId']);
  console.log('Tracking: a pending standing-rule run wakes the agent once with only its run id');

  // ChatGPT can cancel; a new subscription starts a new tracking period.
  assert.ok((await rpc('events/unsubscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery })).result);
  assert.equal((await tracking()).subscriptions[0].state, 'ended');
  mark = posts.length;
  await card(dev.token, A, 'After cancel', { status: '受阻', blocker: 'x' });
  await settle();
  assert.equal(wakes(mark).length, 0);
  const again = (await subscribe()).result;
  assert.equal(again.id, sub.id, 'subscribing again after a cancel starts a new tracking period');
  // The project this connection lost stays out of it even in a new subscription; only a new consent brings it back.
  assert.deepEqual((await tracking()).subscriptions[0].projects, [A]);

  // The owner stops tracking in Aigile: no deliveries, and the client's renewal is refused.
  const stop = await call(owner.token, `/api/my-ais/${agentId}/secretary/tracking/${again.id}`, 'DELETE');
  assert.equal(stop.status, 200);
  mark = posts.length;
  await card(dev.token, A, 'After owner stop', { status: '受阻', blocker: 'y' });
  await settle();
  assert.equal(wakes(mark).length, 0);
  mark = posts.length;
  assert.equal((await subscribe()).error.code, -32001);
  assert.equal(posts.length, mark, 'an owner stop is refused before contacting the callback');
  const other = await api(null, '/api/join', 'POST', { name: 'Other', role: 'PG' });
  assert.equal((await call(other.token, `/api/my-ais/${agentId}/secretary/tracking`)).status >= 400, true);

  // Disconnecting ends every subscription of the connection.
  token = await authorize('cards.read events.subscribe');
  const fresh = (await subscribe({ projects: [A] })).result;
  assert.ok(fresh.id);
  await settle(); // A new subscription is reminded of tasks still open; let that finish first.
  assert.equal((await call(owner.token, `/api/my-ais/${agentId}/disconnect`, 'POST', {})).status, 200);
  mark = posts.length;
  await card(dev.token, A, 'After disconnect', { status: '受阻', blocker: 'z' });
  await app.runScheduled();
  await settle();
  assert.equal(wakes(mark).length, 0);
  view = await tracking();
  assert.equal(view.subscriptions.find(s => s.id === fresh.id).state, 'ended');
  assert.equal(view.subscriptions.find(s => s.id === fresh.id).endReason, 'disconnected');
  assert.equal(view.tracking.available, false);
  const log = JSON.stringify((await api(admin.token, '/api/audit-log')).items);
  for (const secret of [hook, delivery.secret, token]) assert.ok(!log.includes(secret));
  console.log('Tracking: client cancel, owner stop and disconnect end deliveries; logs carry no secrets');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
