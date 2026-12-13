import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example';
const resource = issuer + '/api/chatgpt/mcp';
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', appUrl: issuer, chatgptTestTools: '1' } });
const request = (url, body, bearer) => app(new Request(new URL(url, issuer), {
  method: body ? 'POST' : 'GET',
  headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
  body: body instanceof URLSearchParams ? body : JSON.stringify(body),
}), issuer);
const rpc = (bearer, method, params) => request(resource, { jsonrpc: '2.0', id: 1, method, params }, bearer);

try {
  const challenge = await rpc(null, 'initialize');
  assert.equal(challenge.status, 401);
  const metadata = challenge.headers.get('WWW-Authenticate').match(/resource_metadata="([^"]+)"/)[1];
  const prm = await (await request(metadata)).json();
  assert.equal(prm.resource, resource);
  assert.deepEqual(prm.authorization_servers, [issuer]);
  assert.deepEqual(prm.scopes_supported, ['cards.read', 'events.subscribe', 'cards.write']);
  assert.deepEqual(await (await request('/.well-known/oauth-protected-resource')).json(), prm);
  const as = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, issuer);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.scopes_supported.includes('offline_access'));
  console.log('ChatGPT: discover the protected resource and authorization server');

  const join = async name => (await request('/api/join', { name, role: 'PG' })).json();
  const owner = await join('Tester');
  const project = '預設專案';
  const ai = await (await request('/api/my-ais', { name: 'Helper', runtime: 'external', projects: [project] }, owner.token)).json();
  const card = await (await request('/api/cards', { requestId: 'sample', project, title: 'Do not share' }, owner.token)).json();
  assert.ok(ai.participantId && card.cardId);
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  // RFC 7636 Appendix B
  const code_verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const query = { resource, client_id, redirect_uri, response_type: 'code', state: 'opaque&state', ui_locales: 'en',
    code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', scope: 'cards.read events.subscribe offline_access' };
  const consent = (user = owner, fields = {}, changes = {}) => request('/api/chatgpt/consent', {
    query: new URLSearchParams({ ...query, ...changes }).toString(), aiId: ai.participantId, project, cardId: card.cardId, decision: 'allow', ...fields,
  }, user.token);
  async function authorize() {
    const response = await consent();
    assert.equal(response.status, 200);
    const callback = new URL((await response.json()).redirect);
    assert.equal(callback.origin + callback.pathname, redirect_uri);
    assert.equal(callback.searchParams.get('state'), query.state);
    assert.equal(callback.searchParams.get('iss'), issuer);
    assert.ok(callback.searchParams.get('code'));
    return callback.searchParams.get('code');
  }
  const exchange = (code, fields = {}) => request(as.token_endpoint, new URLSearchParams({
    grant_type: 'authorization_code', client_id, redirect_uri, resource, code, code_verifier, ...fields,
  }));
  const code = await authorize();
  const grant = await (await exchange(code)).json();
  assert.equal(grant.token_type, 'Bearer');
  assert.ok(grant.access_token && grant.refresh_token && grant.expires_in > 0);
  assert.equal(grant.scope, query.scope);
  assert.equal((await exchange(code)).status, 400);
  console.log('ChatGPT: consent for one card, exact callback, one-time PKCE exchange');

  const tool = { name: 'aigile_test_card', arguments: {} };
  const read = token => rpc(token, 'tools/call', tool);
  const token = grant.access_token;
  const modern = (await (await rpc(token, 'server/discover')).json()).result;
  assert.equal(modern.resultType, 'complete');
  assert.ok(modern.supportedVersions.includes('2026-07-28'));
  assert.deepEqual(modern.capabilities.events, {});
  const init = await (await rpc(token, 'initialize', { protocolVersion: '2025-11-25' })).json();
  assert.equal(init.result.protocolVersion, '2025-11-25');
  const list = (await (await rpc(token, 'tools/list')).json()).result.tools;
  assert.deepEqual(init.result.capabilities.events, {});
  const events = (await (await rpc(token, 'events/list')).json()).result.events;
  assert.deepEqual(events.map(e => e.name), ['aigile.test', 'aigile.blocked_cards']);
  assert.deepEqual(events[0].delivery, ['webhook']);
  // The project summary needs only cards.read; the secretary delegation decides whether it appears.
  // Standing-rule tools ride on the same read scope; writing a rule needs cards.write.
  // Improvement suggestions are a read; forwarding them or a follow-up needs cards.write.
  // Anomalies are a read; asking a member about one needs cards.write.
  const ruleReads = ['aigile_rule_preview', 'aigile_rules', 'aigile_rule_runs'];
  assert.deepEqual(list.map(t => t.name), [tool.name, 'aigile_test_pending', 'aigile_blocked_cards', 'aigile_blocked_card_update', 'aigile_project_summary', 'aigile_project_panel', 'aigile_cross_project_summary', ...ruleReads, 'aigile_workflow_read',
    'aigile_improvement_suggestions', 'aigile_anomalies']);
  assert.equal(list[1].annotations.readOnlyHint, true);
  assert.equal(list[0].annotations.readOnlyHint, true);
  assert.equal((await (await rpc(token, 'tools/call', { name: 'aigile_card_create' })).json()).error.code, -32602);
  // A card number the connection cannot resolve to a project it may name is refused before anything else.
  assert.equal((await (await rpc(token, 'tools/call', { ...tool, arguments: { cardId: 'OTHER-1' } })).json()).error.code, -32001);
  assert.deepEqual((await (await read(token)).json()).result.content, [{ type: 'text', text: card.cardId }]);
  assert.equal((await request('/api/me', undefined, token)).status, 401);
  assert.equal((await read(owner.token)).status, 401);
  const mine = async () => (await (await request('/api/my-ais', undefined, owner.token)).json()).items[0].external;
  assert.equal((await mine()).connection, 'connected');
  assert.ok((await mine()).verifiedAt);
  const log = await (await request('/api/audit-log', undefined, owner.token)).json();
  assert.ok(log.items.some(e => e.action === 'chatgpt.read' && e.actorId === ai.participantId && e.detail.result === 'ok'));
  for (const secret of [token, grant.refresh_token, code, card.title]) assert.ok(!JSON.stringify(log).includes(secret));
  const history = await (await request(`/api/my-ais/${ai.participantId}/secretary/activity`, undefined, owner.token)).json();
  const receipt = history.items.find(e => e.action === 'chatgpt.read');
  assert.equal(receipt.source, 'unknown');
  assert.equal(receipt.executorId, ai.participantId);
  assert.equal(receipt.basis, 'consent');
  assert.equal(history.items.find(e => e.action === 'chatgpt.consent').executorId, receipt.ownerId);
  for (const secret of [token, grant.refresh_token, code, card.title]) assert.ok(!JSON.stringify(history).includes(secret));
  console.log('ChatGPT: only the approved number leaves the server; read receipt in My AI and audit log');

  const peer = await join('Other');
  assert.equal((await consent(peer)).status, 403);
  assert.equal((await consent(owner, { project: '第二專案' })).status, 403);
  for (const changes of [{ client_id: 'other' }, { code_challenge_method: 'plain' }, { redirect_uri: redirect_uri + '/extra' },
    { resource: issuer }, { scope: 'cards.write' }, { state: '' }]) assert.equal((await consent(owner, {}, changes)).status, 400);
  const denied = new URL((await (await consent(owner, { decision: 'deny' })).json()).redirect).searchParams;
  assert.equal(denied.get('error'), 'access_denied');
  assert.equal(denied.get('iss'), issuer);
  assert.ok(!denied.has('code'));
  const now = Date.now;
  const later = async (ms, fn) => {
    Date.now = () => now() + ms;
    try { return await fn(); } finally { Date.now = now; }
  };
  const refresh = (value, changes = {}) => request(as.token_endpoint, new URLSearchParams({
    client_id, grant_type: 'refresh_token', refresh_token: value, resource, ...changes,
  }));
  assert.equal((await later(610000, () => read(token))).status, 401);
  assert.equal((await refresh(grant.refresh_token, { resource: issuer })).status, 400);
  const next = await (await later(610000, () => refresh(grant.refresh_token))).json();
  assert.ok(next.refresh_token && next.refresh_token !== grant.refresh_token);
  assert.equal((await read(token)).status, 401);
  assert.equal((await read(next.access_token)).status, 200);
  assert.equal((await refresh(grant.refresh_token)).status, 400);
  assert.equal((await read(next.access_token)).status, 401);
  console.log('ChatGPT: other principals, cancellation, expired access and refresh reuse blocked');

  const pending = await authorize();
  for (const fields of [{ code_verifier: 'a'.repeat(43) }, { resource: issuer }, { client_id: 'other' }, { redirect_uri: issuer }]) {
    assert.equal((await exchange(pending, fields)).status, 400);
  }
  assert.equal((await later(121000, () => exchange(pending))).status, 400);
  const connect = async () => (await exchange(await authorize())).json();
  const revoked = await connect();
  assert.equal((await request(as.revocation_endpoint, new URLSearchParams({ client_id, token: revoked.refresh_token }))).status, 200);
  assert.equal((await read(revoked.access_token)).status, 401);
  const a = await connect();
  const b = await connect();
  assert.equal((await read(a.access_token)).status, 401);
  const path = '/api/my-ais/' + ai.participantId;
  const disconnect = user => request(path + '/disconnect', {}, user.token);
  assert.equal((await disconnect(peer)).status, 404);
  assert.equal((await read(b.access_token)).status, 200);
  assert.equal((await disconnect(owner)).status, 200);
  assert.equal((await read(b.access_token)).status, 401);
  assert.equal((await refresh(b.refresh_token)).status, 400);
  assert.equal((await mine()).connection, 'disconnected');
  const c = await connect();
  for (const op of ['disable', 'enable']) assert.equal((await request(path + '/' + op, {}, owner.token)).status, 200);
  assert.equal((await read(c.access_token)).status, 401);
  const basic = new URL((await (await consent(owner, {}, { scope: 'cards.read' })).json()).redirect);
  const limited = (await (await exchange(basic.searchParams.get('code'))).json()).access_token;
  assert.equal((await rpc(limited, 'events/list')).status, 403);
  assert.deepEqual((await (await rpc(limited, 'tools/list')).json()).result.tools.map(t => t.name), [tool.name, 'aigile_project_summary', 'aigile_project_panel', 'aigile_cross_project_summary', ...ruleReads, 'aigile_workflow_read',
    'aigile_improvement_suggestions', 'aigile_anomalies']);
  console.log('ChatGPT: reconnect, revoke, owner disconnect and disable invalidate old grants');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
