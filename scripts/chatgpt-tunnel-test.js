import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { startServer } from './browser-kit.js';
import { createTestPki } from './test-ldap-server.js';
import { removeBrowserFixture, stopChild } from './test-process.js';

const id = 'tunnel_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const issuer = 'https://issuer.example';
const secret = 'sk-test-never-echo-this';
const profile = (changes = {}) => {
  const result = spawnSync(process.execPath, ['scripts/chatgpt-tunnel-profile.js'], {
    env: { ...process.env, APP_URL: issuer, CHATGPT_TUNNEL_ID: id, CONTROL_PLANE_API_KEY: secret,
      CHATGPT_TUNNEL_HEALTH_PORT: '18442', PORT: '18441', ...changes }, encoding: 'utf8',
  });
  assert.ok(!(result.stdout + result.stderr).includes(secret));
  return result;
};
const result = profile();
assert.equal(result.status, 0, result.stderr);
const client = JSON.parse(result.stdout);
assert.equal(client.config_version, 1);
assert.deepEqual(client.control_plane, { base_url: 'https://api.openai.com', tunnel_id: id, api_key: 'env:CONTROL_PLANE_API_KEY' });
assert.deepEqual(client.mcp.server_urls, [{ channel: 'main', url: 'http://127.0.0.1:18441/api/chatgpt/mcp' }]);
assert.deepEqual(client.mcp.oauth_trusted_origins, [issuer]);
assert.equal(client.health.listen_addr, '127.0.0.1:18442');
for (const bad of [{ APP_URL: 'http://issuer.example' }, { CHATGPT_TUNNEL_ID: secret }, { CHATGPT_TUNNEL_HEALTH_PORT: secret }]) {
  assert.notEqual(profile(bad).status, 0);
}
console.log('Tunnel: loopback profile, public issuer, environment reference only');

const pki = createTestPki('aigile-tunnel-');
assert.ok(pki, 'OpenSSL is required for the local HTTPS test');
const kids = [];
try {
  const base = await startServer(kids, path.join(pki.dir, 'data'), {
    HOST: '127.0.0.1', APP_URL: issuer, CHATGPT_TUNNEL_ID: id, CONTROL_PLANE_API_KEY: secret,
  });
  const request = (url, body, bearer) => fetch(new URL(url, base), {
    method: body ? 'POST' : 'GET', headers: bearer ? { Authorization: 'Bearer ' + bearer } : {},
    body: body instanceof URLSearchParams ? body : JSON.stringify(body),
  });
  const resource = 'https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/' + id;
  const rpc = (token, method = 'tools/call') => request('/api/chatgpt/mcp', {
    jsonrpc: '2.0', id: 1, method, params: { name: 'aigile_test_card', arguments: {} },
  }, token);
  const challenge = await rpc(null, 'initialize');
  assert.equal(challenge.status, 401);
  const metadata = challenge.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(metadata, base + '/.well-known/oauth-protected-resource/api/chatgpt/mcp');
  const prm = await (await request(metadata)).json();
  assert.equal(prm.resource, resource);
  assert.deepEqual(prm.authorization_servers, [issuer]);
  const join = async name => (await request('/api/join', { name, role: 'PG' })).json();
  const owner = await join('Tester'), peer = await join('Peer');
  const project = '預設專案';
  const ai = await (await request('/api/my-ais', { name: 'Helper', runtime: 'external', projects: [project] }, owner.token)).json();
  const card = await (await request('/api/cards', { requestId: 'sample', project, title: 'Private title' }, owner.token)).json();
  const mine = async () => (await (await request('/api/my-ais', undefined, owner.token)).json()).items[0].external;
  assert.equal((await mine()).tunnelId, id);
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const consent = (user, audience) => request('/api/chatgpt/consent', {
    aiId: ai.participantId, project, cardId: card.cardId, decision: 'allow',
    query: new URLSearchParams({ resource: audience, client_id, redirect_uri, state: 'opaque', response_type: 'code',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', scope: 'cards.read events.subscribe' }).toString(),
  }, user.token);
  assert.equal((await consent(peer, resource)).status, 403);
  assert.equal((await consent(owner, issuer + '/api/chatgpt/mcp')).status, 400);
  async function connect() {
    const redirect = new URL((await (await consent(owner, resource)).json()).redirect);
    assert.equal(redirect.searchParams.get('iss'), issuer);
    const exchange = target => request('/api/chatgpt/token', new URLSearchParams({
      grant_type: 'authorization_code', client_id, redirect_uri, resource: target, code: redirect.searchParams.get('code'),
      code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    }));
    assert.equal((await exchange(issuer + '/api/chatgpt/mcp')).status, 400);
    return (await (await exchange(resource)).json()).access_token;
  }
  const token = await connect();
  assert.ok((await (await rpc(token, 'tools/list')).json()).result.tools.some(t => t.name === 'aigile_test_card'));
  assert.deepEqual((await (await rpc(token)).json()).result.content, [{ type: 'text', text: card.cardId }]);
  const next = await connect();
  assert.equal((await rpc(token)).status, 401);
  assert.equal((await rpc(next)).status, 200);
  const aiPath = '/api/my-ais/' + ai.participantId;
  assert.equal((await request(aiPath + '/disconnect', {}, owner.token)).status, 200);
  assert.equal((await rpc(next)).status, 401);
  assert.equal((await mine()).connection, 'disconnected');
  assert.ok(!kids[0].tail.includes(secret));
  console.log('Tunnel: gateway audience, private read, owner-only grant, reconnect and revoke');
} finally {
  for (const child of kids) await stopChild(child);
  await removeBrowserFixture(pki.dir);
}
