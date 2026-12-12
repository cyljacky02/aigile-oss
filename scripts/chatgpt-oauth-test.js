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
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', appUrl: issuer } });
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
  assert.deepEqual(prm.scopes_supported, ['cards.read', 'events.subscribe']);
  assert.deepEqual(await (await request('/.well-known/oauth-protected-resource')).json(), prm);
  const as = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.equal(as.issuer, issuer);
  assert.equal(as.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.scopes_supported.includes('offline_access'));
  console.log('ChatGPT: discover the protected resource and authorization server');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
