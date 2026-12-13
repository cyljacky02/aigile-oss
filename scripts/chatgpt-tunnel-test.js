import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import { startServer } from './browser-kit.js';
import { createTestPki } from './test-ldap-server.js';
import { removeBrowserFixture, stopChild, stopServer } from './test-process.js';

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

// Like the other certificate tests: without OpenSSL the HTTPS half is skipped, unless CI requires it.
function requireTool(available, reason) {
  if (available) return;
  if (process.env.TUNNEL_SMOKE_REQUIRED === '1') assert.fail('chatgpt-tunnel-test: ' + reason);
  console.log('chatgpt-tunnel-test: HTTPS checks skipped (' + reason + ')');
  process.exit(0);
}
const pki = createTestPki('aigile-tunnel-');
requireTool(Boolean(pki), 'OpenSSL CLI is required for the local HTTPS test');
const kids = [];
let polling = true, oauthUp = true, tokenUp = true, callback = 'echo', base;
const health = http.createServer((req, res) => {
  assert.equal(req.url, '/health?details=true');
  res.end(JSON.stringify({ schema_version: 1, ready: true, components: { 'control-plane': {
    status: 'ok', details: { last_success: polling ? new Date().toISOString() : null },
  } } }));
});
const edge = https.createServer(pki.ipCert, async (req, res) => {
  assert.ok(!req.headers.authorization && !req.headers.cookie);
  if (req.url === '/diagnostic') {
    assert.equal(req.method, 'POST');
    let text = '';
    for await (const chunk of req) text += chunk;
    const { challenge } = JSON.parse(text);
    assert.deepEqual(JSON.parse(text), { type: 'verification', challenge });
    assert.ok(challenge.length >= 32);
    if (callback === 'refuse') return res.writeHead(403).end(secret);
    return res.end(JSON.stringify({ challenge: callback === 'echo' ? challenge : 'wrong' }));
  }
  if (!oauthUp) return req.socket.destroy();
  if (req.url === '/api/chatgpt/token') {
    if (!tokenUp) return res.writeHead(503).end();
    assert.equal(req.method, 'POST');
    const response = await fetch(base + req.url, { method: 'POST', body: '' });
    return res.writeHead(response.status).end(await response.text());
  }
  assert.equal(req.url, '/.well-known/oauth-authorization-server');
  res.end(await (await fetch(base + req.url)).text());
});
try {
  await Promise.all([health, edge].map(s => once(s.listen(0, '127.0.0.1'), 'listening')));
  const issuer = 'https://127.0.0.1:' + edge.address().port;
  base = await startServer(kids, path.join(pki.dir, 'data'), {
    HOST: '127.0.0.1', APP_URL: issuer, CHATGPT_TUNNEL_ID: id, CONTROL_PLANE_API_KEY: secret, AIGILE_CHATGPT_TEST_TOOLS: '1',
    CHATGPT_TUNNEL_HEALTH_PORT: String(health.address().port), NODE_EXTRA_CA_CERTS: pki.trustedCa,
    CHATGPT_DIAGNOSTIC_CALLBACK: issuer + '/diagnostic',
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
  const check = async () => {
    const response = await request(aiPath + '/tunnel-check', {}, owner.token);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.ok(!JSON.stringify(report).includes(secret));
    return report;
  };
  assert.equal((await request(aiPath + '/tunnel-check', {}, peer.token)).status, 404);
  assert.equal((await mine()).connection, 'unverified');
  const good = await check();
  assert.equal(good.tunnel, 'polling');
  assert.equal(good.oauth, 'reachable');
  assert.equal(good.callback, 'verified');
  assert.equal(good.eventTracking, 'unverified');
  assert.equal((await mine()).connection, 'connected');
  polling = false;
  assert.equal((await check()).tunnel, 'not_ready');
  assert.equal((await mine()).connection, 'unavailable');
  polling = true;
  oauthUp = false;
  const outage = await check();
  assert.equal(outage.tunnel, 'polling');
  assert.equal(outage.oauth, 'unreachable');
  assert.equal((await mine()).connection, 'unavailable');
  oauthUp = true;
  tokenUp = false;
  assert.equal((await check()).oauth, 'unreachable');
  assert.equal((await mine()).connection, 'unavailable');
  tokenUp = true;
  console.log('Tunnel: polling and HTTPS OAuth are independent; neither grants access');
  for (callback of ['refuse', 'wrong_challenge']) {
    const report = await check();
    assert.equal(report.callback, 'refused');
    assert.equal(report.eventTracking, 'not_ready');
    const info = await mine();
    assert.deepEqual(info.diagnostics, report);
    assert.equal(info.connection, 'connected');
    assert.deepEqual((await (await rpc(next)).json()).result.content, [{ type: 'text', text: card.cardId }]);
  }
  console.log('Tunnel: refusal or failed challenge leaves reads available, tracking not ready');
  assert.equal((await request(aiPath + '/disconnect', {}, owner.token)).status, 200);
  assert.equal((await rpc(next)).status, 401);
  assert.equal((await mine()).connection, 'disconnected');
  const restricted = await connect();
  const policy = await fetch(base + '/api/workspace/secretary-policy', {
    method: 'PUT', headers: { Authorization: 'Bearer ' + owner.token }, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(policy.status, 200);
  assert.equal((await rpc(restricted)).status, 401);
  assert.equal((await consent(owner, resource)).status, 403);
  assert.ok(!kids[0].tail.includes(secret));
  console.log('Tunnel: gateway audience, private read, owner-only grant, reconnect and revoke');
} finally {
  await Promise.all([stopServer(edge), stopServer(health)]);
  for (const child of kids) await stopChild(child);
  await removeBrowserFixture(pki.dir);
}
