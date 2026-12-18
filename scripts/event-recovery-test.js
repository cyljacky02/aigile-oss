// Catch-up and timeout remediation for secretary work, through the ChatGPT MCP
// endpoint, the owner's HTTP API, the rule tick and two fake signed-webhook
// receivers (Web Work and a dot) on one OAuth connection. An accepted callback
// is not handled work: past the time limit Aigile re-reads the card and the
// secretary's comments, then re-notifies the secretary or reminds the owner as
// the rule says. Resolved, paused, revoked or finished work is never chased, and
// retries, a second process, restarts, downtime, expiry and late or replayed
// events never chase twice. The owner's report counts every eligible event.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-event-recovery-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const WORK_UA = 'openai-mcp/1.0.0 (Codex)', DOT_UA = 'openai-mcp/1.0.0';
const minutes = n => n * 60_000;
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
function signed(post) {
  const hook = post.destination === work.delivery.url ? work : dot;
  const headers = new Headers(post.headers);
  const mac = createHmac('sha256', hook.key).update([headers.get('webhook-id'), headers.get('webhook-timestamp'), post.body].join('.')).digest('base64');
  assert.equal(headers.get('webhook-signature'), 'v1,' + mac);
  return { to: hook === work ? 'work' : 'dot', body: JSON.parse(post.body), status: status[post.destination] };
}
const wakes = from => posts.slice(from).map(signed).filter(p => p.body.type !== 'verification');
const cardsIn = list => list.flatMap(w => w.body.data.alerts.map(a => a.cardId));

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const membership = (id, projects) => api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects });
  await membership(ownerId, [A, B]);
  await membership(dev.participant.participantId, [A, B]);
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const patch = async (token, id, fields) => {
    const current = await api(token, '/api/cards/' + id);
    return api(token, '/api/cards/' + id, 'PATCH', { version: current.version, ...fields });
  };
  const anchor = await card(owner.token, A, 'Anchor', { status: '進行中' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A, B] });
  const agentId = agent.participantId;
  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A, cardId: anchor.cardId,
    query: new URLSearchParams({ ...params, scope: 'cards.read events.subscribe cards.write', response_type: 'code', state: 'random',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const code = new URL(consent.redirect).searchParams.get('code');
  const token = (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  let rpcId = 0;
  const rpc = async (method, p, { ua, session } = {}) => {
    const body = { jsonrpc: '2.0', id: ++rpcId, method, params: session ? { ...p, _meta: { 'openai/session': session } } : p };
    const res = await app(new Request('http://localhost' + endpoint, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...(ua ? { 'User-Agent': ua } : {}) } }), 'http://localhost');
    return { status: res.status, ...(await res.json().catch(() => ({}))) };
  };
  const tool = async (name, args, hints) => {
    const out = await rpc('tools/call', { name, arguments: args }, hints);
    if (out.error) return { error: out.error };
    return out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  };
  const W = { ua: WORK_UA, session: 'work-run' }, D = { ua: DOT_UA, session: 'dot-run' };
  const subscribe = (hook, hints, extra = {}) => rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: hook.delivery, ...extra }, hints);
  assert.ok((await subscribe(work, { ua: WORK_UA })).result.id);
  assert.ok((await subscribe(dot, { ua: DOT_UA })).result.id);
  const read = (hints, eventId) => tool('aigile_blocked_cards', eventId ? { eventId } : {}, hints);
  const itemOf = (out, cardId) => out.blocked.find(b => b.cardId === cardId);
  const update = (alertId, state, taskVersion, hints, extra = {}) => tool('aigile_blocked_card_update', { alertId, state, taskVersion, ...extra }, hints);
  const inbox = async prefix => (await api(owner.token, '/api/notifications')).items.filter(n => n.sender?.system && n.preview.startsWith(prefix));
  const chases = () => inbox('[追蹤]');
  const report = () => api(owner.token, `/api/my-ais/${agentId}/secretary/recovery`);
  const reportOf = async cardId => (await report()).items.find(i => i.kind === 'alert' && i.cardId === cardId);
  const activity = async () => (await api(owner.token, `/api/my-ais/${agentId}/secretary/activity?limit=100`)).items;
  // The rule tick is Aigile's clock; `now` stands for the wall time at that tick.
  const tick = async (offset, which = app) => { await which.runRules({ now: Date.now() + offset }); await settle(); };
  const block = async (title, project = A) => {
    const mark = posts.length;
    const c = await card(dev.token, project, title, { status: '受阻', blocker: 'Waiting for ' + title });
    await settle();
    return { card: c, woke: wakes(mark) };
  };

  // Normal handling: read, claim and finish inside the time limit. Nothing is chased.
  const n = await block('Normal');
  assert.deepEqual(n.woke.map(w => w.to).sort(), ['dot', 'work']);
  const nAlert = n.woke[0].body.data.alerts[0].alertId;
  const nEvent = n.woke.find(w => w.to === 'dot').body.eventId;
  assert.equal(itemOf(await read(D, nEvent), n.card.cardId).task.state, 'pending');
  await update(nAlert, 'in_progress', 0, D, { eventId: nEvent });
  assert.equal((await update(nAlert, 'completed', 1, D, { eventId: nEvent, note: 'Owner told' })).task.state, 'completed');
  let mark = posts.length;
  await tick(minutes(130));
  assert.equal(wakes(mark).length, 0, 'finished work is not re-notified');
  assert.equal((await chases()).length, 0);
  let item = await reportOf(n.card.cardId);
  assert.deepEqual([item.result, item.delivered, item.readBack, item.renotified, item.reason], ['completed', true, true, 0, null]);
  console.log('Recovery: work handled in time is a normal completion and is never chased');

  // A callback returns 200 but nothing follows: the task stays open and Aigile keeps the clock.
  const s = await block('Silent');
  const sAlert = s.woke[0].body.data.alerts[0].alertId;
  const firstWorkEvent = s.woke.find(w => w.to === 'work').body.eventId;
  assert.ok(s.woke.every(w => w.status === 200));
  item = await reportOf(s.card.cardId);
  assert.deepEqual([item.result, item.delivered, item.readBack, item.reason], ['open', true, false, 'no_follow_up']);
  mark = posts.length;
  await tick(minutes(30));
  assert.equal(wakes(mark).length, 0, 'nothing happens inside the time limit');
  // Past the limit the default rule re-notifies every surface once with a fresh event; a second process and a retry add nothing.
  const second = createApp({ db, storage: dbStorage(db), docText: '', config });
  mark = posts.length;
  const later = Date.now() + minutes(61);
  await Promise.all([app.runRules({ now: later }), second.runRules({ now: later })]);
  await tick(minutes(61));
  let again = wakes(mark);
  assert.deepEqual(again.map(w => w.to).sort(), ['dot', 'work'], 'each surface is woken once more');
  assert.deepEqual(cardsIn(again), [s.card.cardId, s.card.cardId]);
  assert.ok(again.every(w => w.body.eventId !== firstWorkEvent), 'a re-notification is a new event');
  assert.equal((await chases()).length, 0, 'the owner is not told before the secretary had its second chance');
  // The wake-up payload is lost: the read tool still finds the open task.
  let latest = await read(D);
  item = itemOf(latest, s.card.cardId);
  assert.deepEqual([item.task.state, item.alertId], ['pending', sAlert]);
  // Still nothing: the owner is reminded once, by every process and retry together.
  await Promise.all([app.runRules({ now: Date.now() + minutes(125) }), second.runRules({ now: Date.now() + minutes(125) })]);
  await tick(minutes(126));
  let told = await chases();
  assert.equal(told.length, 1);
  assert.match(told[0].preview, new RegExp(s.card.cardId));
  mark = posts.length;
  await tick(minutes(300));
  assert.equal(wakes(mark).length, 0, 'after the owner is told nothing is chased again');
  assert.equal((await chases()).length, 1);
  // A late result over the original, older event still counts once, as a catch-up completion.
  await update(sAlert, 'in_progress', 0, W, { eventId: firstWorkEvent });
  await update(sAlert, 'completed', 1, W, { eventId: firstWorkEvent });
  assert.equal((await update(sAlert, 'completed', 1, W, { eventId: firstWorkEvent })).duplicate, true, 'a replayed result is a duplicate');
  item = await reportOf(s.card.cardId);
  assert.deepEqual([item.result, item.delivered, item.readBack, item.renotified, !!item.ownerRemindedAt], ['recovered', true, true, 1, true]);
  await tick(minutes(400));
  assert.equal((await chases()).length, 1);
  console.log('Recovery: a 200 callback with no follow-up is re-notified once, then the owner is reminded once; a late result is a catch-up completion');

  // Unblocked before the limit: Aigile re-reads the card and does not chase.
  const r = await block('Resolved');
  await patch(dev.token, r.card.cardId, { status: '進行中' });
  mark = posts.length;
  await tick(minutes(61));
  await tick(minutes(130));
  assert.equal(wakes(mark).length, 0);
  assert.equal((await chases()).length, 1);
  assert.ok((await read(W)).resolved.some(x => x.cardId === r.card.cardId && x.stopChasing));
  item = await reportOf(r.card.cardId);
  assert.deepEqual([item.result, item.reason], ['resolved', null]);
  // Unblocked between the re-notification and the owner reminder: still no chase.
  const r2 = await block('Resolved later');
  mark = posts.length;
  await tick(minutes(61));
  assert.deepEqual(cardsIn(wakes(mark)), [r2.card.cardId, r2.card.cardId]);
  await patch(dev.token, r2.card.cardId, { status: '進行中' });
  await tick(minutes(125));
  assert.equal((await chases()).length, 1, 'a block resolved after the re-notification is not reported to the owner');
  assert.equal((await reportOf(r2.card.cardId)).result, 'resolved');
  console.log('Recovery: a block resolved before the chase is not chased');

  // The secretary commented on the card but never recorded the task: the catch-up check finds it.
  const c = await block('Commented');
  const ctx = await tool('aigile_card_context', { cardId: c.card.cardId }, W);
  const commented = await tool('aigile_card_comment', { project: A, cardId: c.card.cardId, version: ctx.card?.version ?? ctx.version,
    requestId: 'comment-1', confirmed: true, text: 'Asked Dev for the missing key' }, W);
  assert.ok(commented.messageId, JSON.stringify(commented));
  mark = posts.length;
  await tick(minutes(61));
  assert.equal(wakes(mark).length, 0, 'found work is not re-notified');
  assert.equal((await chases()).length, 1);
  item = itemOf(await read(W), c.card.cardId);
  assert.equal(item.task.state, 'completed', 'both surfaces now see the task as done');
  item = await reportOf(c.card.cardId);
  assert.deepEqual([item.result, item.evidence], ['recovered', 'comment']);
  console.log('Recovery: a comment by the secretary on the card counts as handled work, found by the catch-up check');

  // Lost deliveries, a restart and a long outage: one re-notification per time limit, then one owner reminder.
  status[work.delivery.url] = 500;
  status[dot.delivery.url] = 500;
  const lost = await block('Lost');
  assert.ok(lost.woke.every(w => w.status === 500));
  start();
  await app.runScheduled();
  await settle();
  item = await reportOf(lost.card.cardId);
  assert.deepEqual([item.result, item.delivered, item.reason], ['open', false, 'not_delivered']);
  start();
  await tick(minutes(300));
  assert.equal((await reportOf(lost.card.cardId)).renotified, 1, 'an outage longer than several time limits re-notifies once');
  assert.equal((await chases()).length, 1);
  start();
  await tick(minutes(362));
  told = await chases();
  assert.equal(told.length, 2);
  assert.match(told.find(t => t.preview.includes(lost.card.cardId)).preview, /沒有送達/);
  item = await reportOf(lost.card.cardId);
  assert.deepEqual([item.result, item.delivered, item.reason, !!item.ownerRemindedAt], ['open', false, 'not_delivered', true]);
  status[work.delivery.url] = 200;
  status[dot.delivery.url] = 200;
  await patch(dev.token, lost.card.cardId, { status: '進行中' });
  await tick(minutes(500));
  assert.equal((await chases()).length, 2);
  console.log('Recovery: lost deliveries, restarts and downtime still reach the owner exactly once');

  // Expired subscriptions: the secretary cannot be woken, so the owner is told instead.
  const e = await block('Expired');
  assert.ok((await subscribe(work, { ua: WORK_UA }, { ttlMs: 1 })).result);
  assert.ok((await subscribe(dot, { ua: DOT_UA }, { ttlMs: 1 })).result);
  await new Promise(resolve => setTimeout(resolve, 5));
  mark = posts.length;
  await tick(minutes(61));
  assert.equal(wakes(mark).length, 0, 'nothing is sent to an expired subscription');
  told = await chases();
  assert.equal(told.length, 3);
  assert.match(told.find(t => t.preview.includes(e.card.cardId)).preview, /過期/);
  assert.equal((await reportOf(e.card.cardId)).reason, 'agent_unreachable');
  // Renewing later does not restart the chase for work the owner already holds.
  assert.ok((await subscribe(work, { ua: WORK_UA })).result);
  assert.ok((await subscribe(dot, { ua: DOT_UA })).result);
  mark = posts.length;
  await tick(minutes(200));
  assert.deepEqual(cardsIn(wakes(mark)), [], 'the renewed subscription is not re-notified of reminded work');
  assert.equal((await chases()).length, 3);
  console.log('Recovery: expired subscriptions are told apart and the owner is reminded once');

  // Pause defers the chase; revocation stops it for good.
  const p = await block('Paused', B);
  const pAlert = p.woke[0].body.data.alerts[0].alertId;
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/pause`, 'POST', {});
  mark = posts.length;
  await tick(minutes(61));
  await tick(minutes(130));
  assert.equal(wakes(mark).length, 0);
  assert.equal((await chases()).length, 3);
  assert.equal((await reportOf(p.card.cardId)).reason, 'paused');
  await api(owner.token, `/api/my-ais/${agentId}/secretary/activity/resume`, 'POST', {});
  // After the pause the clock starts again; a long pause is not an immediate chase.
  await tick(minutes(130));
  await tick(minutes(185));
  assert.equal(wakes(mark).length, 0, 'a resumed secretary gets a full time limit');
  assert.equal((await reportOf(p.card.cardId)).reason, 'no_follow_up');
  await api(owner.token, `/api/my-ais/${agentId}/secretary`, 'PUT', { preset: 'Assistant', projects: [A, B],
    overrides: { [B]: { preset: 'Custom', actions: ['read', 'summary'] } } });
  await tick(minutes(400));
  await tick(minutes(800));
  assert.equal(wakes(mark).length, 0, 'revoked work is not re-notified');
  assert.equal((await chases()).length, 3, 'revoked work is not reported as overdue');
  item = await reportOf(p.card.cardId);
  assert.deepEqual([item.result, item.reason], ['stopped', 'revoked']);
  const late = await update(pAlert, 'completed', 0, D);
  assert.ok(late.error, 'a late result after revocation is refused');
  console.log('Recovery: a paused secretary is not chased and revoked work stops');

  // A standing rule sets the limit and the disposition; its own runs and the reminder are one chase.
  const rules = `/api/my-ais/${agentId}/secretary/rules`;
  const watch = { project: A, name: 'Blocked watch', trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked',
    notify: ['agent'], timeoutMinutes: 30, onTimeout: 'renotify' };
  const preview = await api(owner.token, rules + '/preview', 'POST', watch);
  assert.equal(preview.rule.onTimeout, 'renotify');
  await api(owner.token, rules, 'POST', { ...watch, previewId: preview.previewId });
  const g = await block('Rule governed');
  await tick(minutes(1));
  mark = posts.length;
  await tick(minutes(32));
  again = wakes(mark);
  assert.ok(again.some(w => w.body.data.ruleRuns.length), 'the rule run is re-notified');
  assert.deepEqual(cardsIn(again), [], 'the reminder for the same card is not sent a second way');
  await tick(minutes(64));
  await tick(minutes(130));
  const ruleTold = (await inbox('[規則]')).filter(t => t.preview.includes('沒有收到外部代理的處理結果'));
  assert.equal(ruleTold.length, 1);
  assert.equal((await chases()).length, 3, 'one card, one owner reminder');
  item = await reportOf(g.card.cardId);
  assert.deepEqual([item.result, !!item.ownerRemindedAt], ['open', true]);
  // Finishing the reminder also closes the rule's run for that card, so the rule does not report it as missed.
  const h = await block('Rule handled');
  await tick(minutes(1));
  const hAlert = h.woke[0].body.data.alerts[0].alertId;
  await update(hAlert, 'in_progress', 0, W);
  await update(hAlert, 'completed', 1, W);
  await tick(minutes(2));
  await tick(minutes(64));
  assert.equal((await inbox('[規則]')).filter(t => t.preview.includes('沒有收到外部代理的處理結果')).length, 1);
  const runs = (await report()).items.filter(i => i.kind === 'rule_run');
  assert.ok(runs.some(i => i.result === 'completed'), JSON.stringify(runs));
  console.log('Recovery: rules set the limit and disposition; a card is chased one way only');

  // The owner must decide: the dot marks the reminder awaiting_owner, comments on the card and closes the
  // rule's wake-up run for the same card. Neither the closed run nor the comment finishes the owner's decision.
  const runOf = async cardId => (await tool('aigile_rule_runs', {}, D)).items.find(i => JSON.stringify(i.digest ?? '').includes(cardId));
  const taskOf = async cardId => itemOf(await read(D), cardId).task.state;
  const before = (await chases()).length;
  const o = await block('Owner decides');
  await tick(minutes(1));
  const oAlert = o.woke[0].body.data.alerts[0].alertId;
  await update(oAlert, 'in_progress', 0, D);
  assert.equal((await update(oAlert, 'awaiting_owner', 1, D, { note: 'Asked the owner whether to buy a key' })).task.state, 'awaiting_owner');
  const oCtx = await tool('aigile_card_context', { cardId: o.card.cardId }, D);
  assert.ok((await tool('aigile_card_comment', { project: A, cardId: o.card.cardId, version: oCtx.card?.version ?? oCtx.version,
    requestId: 'comment-owner', confirmed: true, text: 'Asked the owner to decide' }, D)).messageId);
  const oRun = await runOf(o.card.cardId);
  assert.ok(oRun, 'the rule woke the agent for this card');
  assert.equal((await tool('aigile_rule_run_complete', { runId: oRun.runId, outcome: 'done' }, D)).state, 'completed');
  await tick(minutes(2));
  assert.equal(await taskOf(o.card.cardId), 'awaiting_owner', 'a closed rule run does not finish the owner\'s decision');
  mark = posts.length;
  await tick(minutes(32));
  await tick(minutes(64));
  assert.equal(await taskOf(o.card.cardId), 'awaiting_owner', 'a comment does not finish the owner\'s decision');
  assert.deepEqual(cardsIn(wakes(mark)), [], 'work waiting on the owner is not re-notified');
  told = (await chases()).filter(t => t.preview.includes(o.card.cardId));
  assert.deepEqual([told.length, (await chases()).length], [1, before + 1], 'the owner is reminded once');
  assert.match(told[0].preview, new RegExp(o.card.cardId + '.*正等你決定'));
  item = await reportOf(o.card.cardId);
  assert.deepEqual([item.result, item.reason, !!item.ownerRemindedAt], ['awaiting_owner', 'awaiting_owner', true]);
  await tick(minutes(200));
  assert.equal((await chases()).length, before + 1);
  // Work still in the secretary's hands is finished by the closed rule run, as before.
  for (const [title, claim] of [['Rule closes pending', false], ['Rule closes claimed', true]]) {
    const k = await block(title);
    await tick(minutes(1));
    if (claim) await update(k.woke[0].body.data.alerts[0].alertId, 'in_progress', 0, D);
    assert.equal((await tool('aigile_rule_run_complete', { runId: (await runOf(k.card.cardId)).runId, outcome: 'done' }, D)).state, 'completed');
    await tick(minutes(2));
    assert.equal(await taskOf(k.card.cardId), 'completed', title);
    assert.equal((await reportOf(k.card.cardId)).evidence, 'rule_run', title);
  }
  assert.equal((await chases()).length, before + 1);
  console.log('Recovery: a closed rule run or a comment never finishes work awaiting the owner; the owner is reminded once');

  // The report counts every eligible event: received, read back, result and why it is not done.
  const all = await report();
  const alerts = await db.all('SELECT id FROM secretary_alerts WHERE agent_id = ?', agentId);
  const agentRuns = await db.all(`SELECT r.id FROM secretary_rule_runs r JOIN secretary_rules s ON s.id = r.rule_id
    WHERE s.agent_id = ? AND s.notify LIKE '%"agent"%'`, agentId);
  assert.equal(all.totals.events, alerts.length + agentRuns.length);
  assert.equal(all.items.length, all.totals.events);
  assert.equal(Object.values(all.totals.results).reduce((a, b) => a + b, 0), all.totals.events);
  assert.equal(all.totals.delivered, all.items.filter(i => i.delivered).length);
  assert.equal(all.totals.readBack, all.items.filter(i => i.readBack).length);
  assert.ok(all.totals.results.completed >= 1 && all.totals.results.recovered >= 2, JSON.stringify(all.totals));
  assert.ok(all.items.filter(i => !['completed', 'recovered', 'failed', 'resolved'].includes(i.result)).every(i => i.reason),
    'every unfinished event names a reason');
  const stranger = await call(dev.token, `/api/my-ais/${agentId}/secretary/recovery`);
  assert.ok(stranger.status >= 400, 'only the owner sees the report');
  const log = await activity();
  for (const action of ['secretary.tracking.renotify', 'secretary.tracking.remind_owner', 'secretary.tracking.recover']) {
    assert.ok(log.some(x => x.action === action && x.source === 'background'), action);
  }
  console.log('Recovery: the report uses every eligible event as the denominator');

  // No paid model ran and nothing left Aigile except signed callbacks to the platform.
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM cloud_runs')).n, 0);
  assert.ok(posts.every(x => x.destination.startsWith('https://connectors.api.openai.com/')));
  const audit = JSON.stringify((await api(admin.token, '/api/audit-log')).items);
  for (const secret of [work.delivery.secret, dot.delivery.secret, work.delivery.url]) assert.ok(!audit.includes(secret));
  console.log('Recovery: no cloud model runs and no callback secrets in the logs');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
