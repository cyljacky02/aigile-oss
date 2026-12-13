// The owner's pause on a ChatGPT connection, through the OAuth endpoints, the
// MCP endpoint and the owner's HTTP API. A pause keeps the connection: the token
// authenticates and refreshes and tracking stays subscribed, but nothing is read,
// written or sent, discovery metadata names no project, and a renewal sends
// nothing outward. After resume the same connection gets the wake-ups that waited.
// A project that lost a right leaves the connection's subscriptions for good,
// paused or not, even when the right comes back; a disconnect or an expiry during
// a pause ends the connection as it would without one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-pause-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const hook = 'https://connectors.api.openai.com/hooks/dot';
const secret = n => 'whsec_' + Buffer.alloc(32, n).toString('base64');
const delivery = { mode: 'webhook', url: hook, secret: secret(7) };
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    const body = JSON.parse(init.body);
    posts.push(body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const settle = async () => { await app.flushBackground(); await app.runScheduled(); await app.flushBackground(); };

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const devId = dev.participant.participantId;
  for (const id of [ownerId, devId]) await api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects: [A, B] });
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const devCardB = await card(dev.token, B, 'Beta work', { status: '進行中' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  const pause = () => api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  const resume = () => api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  let refresh;
  const connect = async () => {
    const res = await call(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId,
      query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 's',
        code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
    assert.equal(res.status, 200, res.text);
    const code = new URL(res.body.redirect).searchParams.get('code');
    const issued = await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
      grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true);
    refresh = issued.refresh_token;
    return issued.access_token;
  };
  const renewToken = () => call(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, grant_type: 'refresh_token', refresh_token: refresh }), true);
  const rpc = (token, method, p) => call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p });
  const tool = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).body;
  const data = out => out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  const subscribe = (token, args = {}, to = delivery) => rpc(token, 'events/subscribe', { name: 'aigile.blocked_cards', arguments: args, delivery: to });
  const tracking = async () => api(owner.token, `${secretary}/tracking`);
  const subOf = async id => (await tracking()).subscriptions.find(s => s.id === id);
  const alertsOf = from => posts.slice(from).filter(p => p.name === 'aigile.blocked_cards').flatMap(p => p.data.alerts);
  // Every discovery answer a client can ask for without calling a tool.
  const discovery = async token => {
    const out = {};
    for (const method of ['initialize', 'tools/list', 'events/list', 'resources/list', 'resources/templates/list']) {
      const res = await rpc(token, method, method === 'initialize' ? { protocolVersion: '2025-06-18' } : {});
      assert.equal(res.status, 200, `${method}: ${res.status}`);
      out[method] = res.body;
    }
    return JSON.stringify(out);
  };
  const namesNoProject = (text, why) => {
    for (const p of [A, B]) assert.ok(!text.includes(p), `${why}: discovery names ${p}: ${text.slice(0, 400)}`);
  };
  const projectEnum = async token => (await rpc(token, 'tools/list')).body.result.tools
    .find(t => t.name === 'aigile_project_summary').inputSchema.properties.project;

  let token = await connect();

  // ===== Discovery metadata names a project only when its project data may be shared now =====
  assert.deepEqual((await projectEnum(token)).enum, [A, B]);
  assert.match((await projectEnum(token)).description, new RegExp(A));
  const policy = await api(admin.token, '/api/workspace/external-sharing');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, categories: ['messages'] });
  assert.equal((await rpc(token, 'tools/list')).status, 200, 'messages alone still serve the connection');
  namesNoProject(await discovery(token), 'workspace sharing of messages only');
  const scopedTools = (await rpc(token, 'tools/list')).body.result.tools.filter(t => t.inputSchema?.properties?.project);
  assert.ok(scopedTools.length, 'project tools are still listed');
  for (const t of scopedTools) assert.equal(t.inputSchema.properties.project.enum, undefined, t.name);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  const personal = `/api/my-ais/${agentId}/external-sharing`;
  const ownCategories = (await api(owner.token, personal)).categories;
  await api(owner.token, personal, 'PUT', { categories: ownCategories.filter(c => c !== 'projects') });
  namesNoProject(await discovery(token), 'personal sharing without projects');
  await api(owner.token, personal, 'PUT', { categories: ownCategories });
  // Only the project whose project data is released is named, and only it is the default.
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, projects: [B] });
  assert.deepEqual((await projectEnum(token)).enum, [B]);
  assert.ok(!(await discovery(token)).includes(A));
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  await pause();
  namesNoProject(await discovery(token), 'paused');
  await resume();
  assert.deepEqual((await projectEnum(token)).enum, [A, B]);
  console.log('Discovery: tool schemas name projects only while the projects category and current rights release them; never while paused');

  // ===== A pause keeps the subscription without sending anything; resume delivers what waited =====
  const sub = (await subscribe(token)).body.result;
  assert.ok(sub?.id, 'subscribed');
  assert.deepEqual((await subOf(sub.id)).projects, [A, B]);
  await pause();
  const quiet = posts.length;
  const blockedA = await card(dev.token, A, 'Blocked while paused', { status: '受阻', blocker: 'Vendor' });
  await settle();
  assert.equal(posts.length, quiet, 'nothing is sent while paused');
  // ChatGPT renews before refreshBefore; the renewal keeps the subscription but sends nothing, not even a verification.
  const before = (await db.get('SELECT expires_at FROM secretary_subscriptions WHERE id = ?', sub.id)).expires_at;
  await db.run('UPDATE secretary_subscriptions SET expires_at = ? WHERE id = ?', Date.now() + 60_000, sub.id);
  const renewal = (await subscribe(token)).body;
  assert.equal(renewal.result?.id, sub.id, 'a paused connection renews its subscription: ' + JSON.stringify(renewal));
  assert.ok(Date.parse(renewal.result.refreshBefore) > Date.now() + 60_000, 'the renewal keeps the subscription past the pause so far');
  assert.ok(Number(before) > 0);
  assert.equal(posts.length, quiet, 'a paused renewal sends no verification');
  // A renewal that would change the callback secret needs a verification, which waits for resume.
  const changed = (await subscribe(token, {}, { ...delivery, secret: secret(9) })).body;
  assert.ok(changed.error, 'a changed callback is not accepted while paused: ' + JSON.stringify(changed));
  assert.equal(posts.length, quiet);
  // A new subscription is not started while paused.
  assert.ok((await subscribe(token, {}, { ...delivery, url: hook + '/other' })).body.error);
  assert.equal(posts.length, quiet);
  // The token keeps refreshing; the read tool says paused and names nothing.
  const refreshed = await renewToken();
  assert.equal(refreshed.status, 200, refreshed.text);
  token = refreshed.body.access_token;
  refresh = refreshed.body.refresh_token;
  const pausedRead = await tool(token, 'aigile_blocked_cards');
  assert.equal(data(pausedRead).tracking, 'paused');
  for (const s of [A, B, blockedA.cardId, 'Vendor']) assert.ok(!JSON.stringify(pausedRead).includes(s), s);
  assert.equal((await subOf(sub.id)).state, 'active');
  // Resume: the same connection, without reconnecting, gets the wake-up that waited and can read and claim it.
  await resume();
  await app.flushBackground();
  const woke = alertsOf(quiet);
  assert.deepEqual(woke.map(a => a.cardId), [blockedA.cardId], 'the wake-up that waited is delivered after resume: ' + JSON.stringify(posts.slice(quiet)));
  const read = data(await tool(token, 'aigile_blocked_cards'));
  assert.equal(read.tracking, true);
  const item = read.blocked.find(b => b.cardId === blockedA.cardId);
  assert.ok(item, JSON.stringify(read));
  const claimed = data(await tool(token, 'aigile_blocked_card_update', { alertId: item.alertId, state: 'completed', taskVersion: item.task.version }));
  assert.equal(claimed.task.state, 'completed', JSON.stringify(claimed));
  console.log('Pause: renewal and token refresh keep the connection with no outbound traffic; after resume the waiting wake-up is delivered and handled');

  // ===== An approved plan does not run while paused; it runs after resume =====
  const ctxB = data(await tool(token, 'aigile_card_context', { project: B }));
  assert.equal(ctxB.project, B, JSON.stringify(ctxB));
  const asked = data(await tool(token, 'aigile_card_update', { project: B, cardId: devCardB.cardId, version: devCardB.version, requestId: 'u1',
    confirmed: true, title: 'Beta work, renamed' }));
  assert.equal(asked.error, 'APPROVAL_REQUIRED', JSON.stringify(asked));
  assert.equal((await call(owner.token, `/api/secretary/approvals/${asked.approval.id}`, 'POST', { decision: 'approve', version: asked.approval.version })).status, 200);
  await pause();
  const resumedPaused = await tool(token, 'aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version });
  assert.ok(resumedPaused.error || resumedPaused.result?.isError || resumedPaused.result?.structuredContent?.error,
    'an approved plan is refused while paused: ' + JSON.stringify(resumedPaused));
  for (const s of [A, B, devCardB.cardId, 'Beta work']) assert.ok(!JSON.stringify(resumedPaused).includes(s), s);
  assert.equal((await api(owner.token, '/api/cards/' + devCardB.cardId)).title, 'Beta work', 'nothing written while paused');
  await resume();
  const done = data(await tool(token, 'aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version }));
  assert.equal(done.state, 'completed', JSON.stringify(done));
  assert.equal((await api(owner.token, '/api/cards/' + devCardB.cardId)).title, 'Beta work, renamed');
  console.log('Approval: an approved plan is refused while paused and nothing changes; it completes after resume');

  // ===== A project that lost monitoring during a pause stays out of the subscription after the right returns =====
  await pause();
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B], overrides: { [B]: { preset: 'Custom', actions: ['read', 'summary'] } } });
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });
  const lostMark = posts.length;
  const blockedB = await card(dev.token, B, 'Blocked in lost B', { status: '受阻', blocker: 'Supplier' });
  await resume();
  await settle();
  for (const a of alertsOf(lostMark)) assert.notEqual(a.project, B, 'a project that lost monitoring is not delivered: ' + JSON.stringify(a));
  assert.ok(!JSON.stringify(posts.slice(lostMark)).includes(blockedB.cardId), 'its card never leaves');
  assert.deepEqual((await subOf(sub.id)).projects, [A], 'it left the subscription for good');
  const afterLoss = data(await tool(token, 'aigile_blocked_cards'));
  assert.deepEqual(afterLoss.trackedProjects, [A]);
  assert.ok(!JSON.stringify(afterLoss).includes(blockedB.cardId));
  // Neither a renewal nor a new subscription on this connection brings it back.
  const kept = (await subscribe(token)).body;
  assert.equal(kept.result?.id, sub.id, JSON.stringify(kept));
  assert.deepEqual((await subOf(sub.id)).projects, [A]);
  assert.ok((await subscribe(token, { projects: [B] }, { ...delivery, url: hook + '/b' })).body.error, 'a new subscription cannot track the lost project');
  const fresh = (await subscribe(token, {}, { ...delivery, url: hook + '/all' })).body.result;
  assert.deepEqual((await subOf(fresh.id)).projects, [A], 'a new subscription leaves the lost project out');
  await settle();
  assert.ok(!JSON.stringify(posts.slice(lostMark)).includes(blockedB.cardId));
  assert.equal((await tool(token, 'aigile_project_summary', { project: B })).error?.code, -32001);
  console.log('Loss: monitoring removed and restored during a pause keeps the project out of renewal, reads and delivery');

  // The same loss without a pause and without any scan in between.
  token = await connect();
  const sub2 = (await subscribe(token, {}, { ...delivery, url: hook + '/second' })).body.result;
  assert.deepEqual((await subOf(sub2.id)).projects, [A, B], 'a new consent serves the project again');
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B], overrides: { [B]: { preset: 'Custom', actions: ['read', 'summary'] } } });
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });
  const lostMark2 = posts.length;
  const blockedB2 = await card(dev.token, B, 'Blocked in lost B again', { status: '受阻', blocker: 'Supplier' });
  await settle();
  assert.ok(!JSON.stringify(posts.slice(lostMark2)).includes(blockedB2.cardId), 'not delivered after the right came back');
  assert.deepEqual((await subOf(sub2.id)).projects, [A]);
  assert.deepEqual(data(await tool(token, 'aigile_blocked_cards')).trackedProjects, [A]);
  console.log('Loss: the same holds without a pause');

  // ===== A disconnect during a pause ends the connection and its subscription =====
  await pause();
  assert.equal((await rpc(token, 'tools/list')).status, 200);
  await api(owner.token, `/api/my-ais/${agentId}/disconnect`, 'POST', {});
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'a disconnected paused connection is challenged');
  assert.equal((await renewToken()).status, 400, 'its token no longer refreshes');
  assert.equal((await subscribe(token, {}, { ...delivery, url: hook + '/second' })).status, 401);
  await resume();
  const goneMark = posts.length;
  await card(dev.token, A, 'Blocked after disconnect', { status: '受阻' });
  await settle();
  assert.equal(posts.length, goneMark, 'nothing is delivered after a disconnect during a pause');
  assert.equal((await subOf(sub2.id)).state, 'ended');
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'resume does not revive a disconnected connection');
  console.log('Disconnect: during a pause it ends the token, the refresh and the subscription; resume revives nothing');

  // ===== Expiry during a pause: the access token =====
  token = await connect();
  await pause();
  await db.run('UPDATE chatgpt_grants SET access_until = ? WHERE ai_id = ?', Date.now() - 1, agentId);
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'an expired access token is challenged while paused');
  const again = await renewToken();
  assert.equal(again.status, 200, again.text);
  token = again.body.access_token;
  refresh = again.body.refresh_token;
  await resume();
  console.log('Expiry: an expired access token is challenged while paused and refreshes like any other');

  // ===== Expiry during a pause: only the subscription, the grant stays valid =====
  const sub3 = (await subscribe(token, {}, { ...delivery, url: hook + '/third' })).body.result;
  assert.ok(sub3?.id);
  await pause();
  await db.run('UPDATE secretary_subscriptions SET expires_at = ? WHERE id = ?', Date.now() - 1, sub3.id);
  const subMark = posts.length;
  const lapsed = (await subscribe(token, {}, { ...delivery, url: hook + '/third' })).body;
  assert.ok(lapsed.error, 'an expired subscription is not renewed while paused: ' + JSON.stringify(lapsed));
  assert.equal(posts.length, subMark, 'and nothing is sent for it');
  assert.equal((await subOf(sub3.id)).state, 'expired', 'nor is its lifetime extended');
  assert.equal((await rpc(token, 'tools/list')).status, 200, 'the connection itself stays');
  await resume();
  await card(dev.token, A, 'Blocked after the subscription expired', { status: '受阻' });
  await settle();
  assert.equal(posts.slice(subMark).filter(p => p.name === 'aigile.blocked_cards').length, 0, 'an expired subscription is not delivered after resume');
  // After resume only a renewal with a fresh verification brings it back.
  const restarted = (await subscribe(token, {}, { ...delivery, url: hook + '/third' })).body.result;
  assert.equal(restarted?.id, sub3.id);
  assert.deepEqual(posts.slice(subMark).map(p => p.type), ['verification']);
  assert.equal((await subOf(sub3.id)).state, 'active');
  console.log('Expiry: a subscription that expired during a pause is not renewed; after resume only a verified renewal follows');

  // ===== Expiry during a pause: only the grant, the subscription still valid =====
  await pause();
  assert.equal((await subOf(sub3.id)).state, 'active');
  await db.run('UPDATE chatgpt_grants SET expires_at = ? WHERE ai_id = ?', Date.now() - 1, agentId);
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'an expired grant is challenged while paused');
  assert.equal((await renewToken()).status, 400, 'and does not refresh');
  assert.equal((await subscribe(token, {}, { ...delivery, url: hook + '/third' })).status, 401, 'nor renew its subscription');
  await resume();
  const grantMark = posts.length;
  await card(dev.token, A, 'Blocked after the grant expired', { status: '受阻' });
  await settle();
  assert.equal(posts.length, grantMark, 'nothing is delivered after the grant expired during a pause');
  assert.equal((await subOf(sub3.id)).state, 'ended', 'and its subscription ends with it');
  console.log('Expiry: a grant that expired during a pause is challenged and refused; its subscription delivers nothing after resume');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
