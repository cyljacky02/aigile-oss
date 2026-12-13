import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-events-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example';
const resource = issuer + '/api/chatgpt/mcp';
const url = 'https://connectors.api.openai.com/test';
const key = randomBytes(32);
const delivery = { mode: 'webhook', url, secret: 'whsec_' + key.toString('base64') };
const posts = [];
let echo = false;
let responseStatus = 200;
const config = { openJoin: '1', appUrl: issuer, chatgptTestTools: '1', masterKey: 'local fixture', eventFetch: async (destination, init) => {
  posts.push({ destination, ...init });
  const body = JSON.parse(init.body);
  return Response.json({ challenge: echo ? body.challenge : 'wrong' }, { status: responseStatus });
} };
const start = () => createApp({ db, storage: dbStorage(db), docText: '', config });
let app = start();
const request = (url, body, token, method = body ? 'POST' : 'GET') => app(new Request(new URL(url, issuer), {
  method, headers: token ? { Authorization: 'Bearer ' + token, 'MCP-Protocol-Version': '2026-07-28' } : {},
  body: body instanceof URLSearchParams ? body : JSON.stringify(body),
}), issuer);
const rpc = async (token, method, params) => (await request(resource, { jsonrpc: '2.0', id: 1, method, params }, token)).json();
const project = '預設專案';
async function connect(name, admin) {
  const owner = await (await request('/api/join', { name, role: 'PG' })).json();
  if (admin) {
    const me = await (await request('/api/me', undefined, owner.token)).json();
    assert.equal((await request('/api/participants/' + me.participantId + '/projects', { projects: [project] }, admin, 'PUT')).status, 200);
  }
  const ai = await (await request('/api/my-ais', { name: name + 'Helper', runtime: 'external', projects: [project] }, owner.token)).json();
  const card = await (await request('/api/cards', { requestId: 'sample', project, title: 'Never send this' }, owner.token)).json();
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const query = new URLSearchParams({ resource, client_id, redirect_uri, response_type: 'code', state: 'sample',
    code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', scope: 'cards.read events.subscribe' });
  const authorize = async () => {
    const result = await (await request('/api/chatgpt/consent', { query: query.toString(), aiId: ai.participantId, project,
      cardId: card.cardId, decision: 'allow' }, owner.token)).json();
    const code = new URL(result.redirect).searchParams.get('code');
    const grant = await (await request('/api/chatgpt/token', new URLSearchParams({ resource, client_id, redirect_uri, code,
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', grant_type: 'authorization_code' }))).json();
    return grant.access_token;
  };
  return { owner: owner.token, token: await authorize(), ai: ai.participantId, authorize };
}
function verify(post, subscription) {
  assert.equal(post.method, 'POST');
  assert.equal(post.destination, url);
  assert.equal(post.redirect, 'error');
  const headers = new Headers(post.headers);
  assert.equal(headers.get('X-MCP-Subscription-Id'), subscription);
  const time = headers.get('webhook-timestamp');
  assert.ok(Math.abs(time - Date.now() / 1000) < 5);
  const id = headers.get('webhook-id');
  const mac = createHmac('sha256', key).update([id, time, post.body].join('.')).digest('base64');
  assert.equal(headers.get('webhook-signature'), 'v1,' + mac);
  const body = JSON.parse(post.body);
  if (body.type !== 'verification') assert.equal(body.eventId, id);
  return body;
}

try {
  const { owner, token, ai, authorize } = await connect('Tester');
  const sub = { name: 'aigile.test', arguments: { channel: 'work' }, delivery };
  const subscribe = changes => rpc(token, 'events/subscribe', { ...sub, ...changes });
  // Without a tunnel, My AI still says whether event tracking is ready and why not;
  // lookups keep working while the callback is refused.
  const external = async () => (await (await request('/api/my-ais', undefined, owner)).json()).items.find(i => i.participantId === ai).external;
  const readiness = async () => {
    const info = await external();
    assert.equal(info.connection, 'connected', 'callback trouble never disconnects lookups');
    assert.equal(info.tunnelId, undefined);
    const context = await rpc(token, 'tools/call', { name: 'aigile_test_card', arguments: {} });
    assert.ok(!context.error && !context.result.isError, 'cards.read tools stay usable');
    const { ready, reason, detail } = info.eventTracking;
    return { ready, reason, detail };
  };
  assert.deepEqual(await readiness(), { ready: false, reason: 'never_verified', detail: null });
  for (const bad of ['http://connectors.api.openai.com', 'https://127.0.0.1', url + '#fragment', 'blob:' + url,
    'https://connectors.api.openai.com.example', 'https://user@connectors.api.openai.com', 'https://connectors.api.openai.com:8443']) {
    assert.equal((await subscribe({ delivery: { ...delivery, url: bad } })).error.code, -32602);
  }
  for (const change of [{ ttlMs: 0 }, { arguments: { channel: 'other' } }, { delivery: { ...delivery, secret: 'whsec_eA==' } }]) {
    assert.equal((await subscribe(change)).error.code, -32602);
  }
  assert.equal(posts.length, 0);
  assert.equal((await subscribe()).error.code, -32015);
  const logAfterError = (await (await request('/api/audit-log', undefined, owner)).json()).items;
  assert.ok(logAfterError.some(e => e.action === 'chatgpt.test.verification' && e.detail.reason === 'challenge_failed'));
  assert.deepEqual(await readiness(), { ready: false, reason: 'verification_failed', detail: 'challenge_failed' });
  echo = true;
  const { result } = await subscribe({ ttlMs: 300000 });
  assert.deepEqual(await readiness(), { ready: true, reason: null, detail: null });
  assert.equal(result.resultType, 'complete');
  assert.ok(Date.parse(result.refreshBefore) > Date.now() + 290000);
  const challenge = verify(posts.at(-1), result.id);
  assert.equal(challenge.type, 'verification');
  assert.ok(challenge.challenge);
  assert.equal((await subscribe({ ttlMs: null })).result.id, result.id);
  console.log('MCP events: restricted HTTPS destination, signed challenge, idempotent renewal');
  const path = '/api/chatgpt/test-events/' + ai;
  const send = (channel = 'work', user = owner) => request(path, { channel }, user);
  const read = (args, bearer = token) => rpc(bearer, 'tools/call', { name: 'aigile_test_pending', arguments: args });
  const audit = async () => (await (await request('/api/audit-log', undefined, owner)).json()).items;
  const peer = await connect('Second', owner);
  assert.equal((await send('work', peer.owner)).status, 404);
  await rpc(peer.token, 'events/unsubscribe', sub);
  app = start();
  const sent = await (await send()).json();
  assert.equal(sent.status, 200);
  assert.ok(sent.item);
  assert.equal(sent.accepted, true);
  const wake = verify(posts.at(-1), result.id);
  assert.deepEqual(Object.keys(wake.data), ['signal']);
  assert.ok(!JSON.stringify(wake).includes(sent.item));
  assert.ok(!(await audit()).some(e => e.action === 'chatgpt.test.read'));
  assert.ok((await read({ channel: 'dot' })).error);
  assert.ok((await read({ channel: 'work' }, peer.token)).error);
  assert.equal((await read({ channel: 'work' })).result.content[0].text, sent.item);
  assert.equal((await read({ channel: 'work', signal: wake.data.signal })).result.content[0].text, sent.item);
  const log = await audit();
  assert.deepEqual(log.filter(e => e.action === 'chatgpt.test.read').map(e => e.detail.signal), ['matched', 'absent']);
  assert.ok(log.some(e => e.action === 'chatgpt.test.read' && e.detail.item === sent.item && e.actorId === ai));
  for (const secret of [url, delivery.secret, token, wake.data.signal]) assert.ok(!JSON.stringify(log).includes(secret));
  console.log('MCP events: restart, owner isolation, minimal wake, independent reads with and without payload');
  assert.equal((await send()).status, 409);
  const dot = { arguments: { channel: 'dot' } };
  assert.ok((await subscribe(dot)).result);
  responseStatus = 410;
  const failed = await (await send('dot')).json();
  assert.equal(failed.status, 410);
  assert.equal(failed.accepted, false);
  assert.deepEqual(await readiness(), { ready: false, reason: 'outbound_refused', detail: 410 });
  assert.ok(Date.parse((await external()).eventTracking.checkedAt) > Date.now() - 10000);
  assert.notEqual(failed.item, sent.item);
  assert.equal((await read(dot.arguments)).result.content[0].text, failed.item);
  responseStatus = 200;
  const now = Date.now;
  try {
    Date.now = () => now() + 120000;
    assert.ok((await subscribe({ ...dot, ttlMs: 1000 })).result);
    assert.equal((await external()).eventTracking.ready, true, 'a verified callback makes tracking ready again');
    Date.now = () => now() + 121001;
    assert.ok((await read(dot.arguments)).error);
    assert.equal((await send('dot')).status, 409);
  } finally { Date.now = now; }
  console.log('MCP events: one-shot delivery, callback refused, dot isolation and expiry');
  console.log('MCP events: without a tunnel My AI reports event tracking readiness and why it is not ready');
  const before = posts.length;
  for (let n = 0; n < 2; n++) assert.ok((await rpc(token, 'events/unsubscribe', sub)).result);
  assert.equal((await send()).status, 409);
  assert.equal(posts.length, before);
  assert.ok((await read({ channel: 'work' })).error);
  assert.ok((await subscribe()).result);
  async function delegate(actions) {
    const res = await request('/api/my-ais/' + ai + '/secretary', { preset: 'Custom', actions, projects: [project] }, owner, 'PUT');
    assert.equal(res.status, 200);
  }
  await delegate(['read']);
  assert.equal((await send()).status, 403);
  // Narrowing the delegation revokes the connection; restoring it does not revive the old token.
  assert.equal((await subscribe()).error, 'invalid_token');
  assert.equal(posts.length, before + 1);
  await delegate(['monitor', 'read']);
  assert.equal((await subscribe()).error, 'invalid_token');
  assert.equal((await send()).status, 403);
  const renewed = await authorize();
  assert.ok((await rpc(renewed, 'events/subscribe', sub)).result);
  assert.ok((await send()).ok);
  await delegate(['monitor']);
  assert.ok((await read({ channel: 'work' }, renewed)).error);
  console.log('MCP events: recheck delegation on subscription, delivery and read');
  assert.equal((await request('/api/my-ais/' + ai + '/disconnect', {}, owner)).status, 200);
  assert.equal((await send()).status, 403);
  assert.equal(posts.length, before + 3);
  console.log('MCP events: no delivery after cancellation or disconnect');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
