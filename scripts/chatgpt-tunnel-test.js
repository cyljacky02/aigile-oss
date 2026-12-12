import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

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
