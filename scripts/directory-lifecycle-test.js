import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { openTestDb } from './test-db.js';
import { testToken } from './test-token.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-directory-lifecycle-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
const live = createLiveHub();
const company = { id: '03278e6f-3e51-46c6-8e43-98dcca2f0c3b', displayName: 'Company Member', enabled: true };
const login = { username: 'employee', password: 'company-fixture-password' };
let unavailable = false;
const directory = {
  scope: 'lifecycle-fixture', allowInsecureHttp: true,
  async verify({ login: name, password }) {
    if (unavailable) throw new Error('Temporary fixture outage');
    return company.enabled && name === login.username && password === login.password ? company : null;
  },
  async lookupById(id) {
    if (unavailable) throw new Error('Temporary fixture outage');
    return id === company.id ? company : null;
  },
};
const site = 'http://localhost';
const app = createApp({ db, live, docText: '', config: { directory, rateLimitPerMin: '100000', authFailLimit: 2 } });
function request(token, route, method = 'GET', body) {
  return app(new Request(site + route, {
    method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), site);
}
async function call(token, route, method = 'GET', body, status = 200) {
  const res = await request(token, route, method, body);
  const result = await res.json();
  assert.equal(res.status, status, method + ' ' + route + ' ' + JSON.stringify(result));
  return result;
}
async function stream(token) {
  const response = await request(token, '/api/live');
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: hello/);
  return reader;
}

try {
  const root = await call(null, '/api/join', 'POST', { name: 'DirectoryAdmin' }, 201);
  const member = await call(null, '/api/join', 'POST', { name: 'DirectoryMember' }, 201);
  const memberId = member.participant.participantId;
  const memberPassword = 'member-local-password';
  await call(member.token, '/api/me/password', 'PUT', {
    username: 'directory-member', newPassword: memberPassword, newPasswordAgain: memberPassword,
  });
  const project = (await call(root.token, '/api/projects', 'POST', { name: 'DirectoryProject', visibility: 'open' }, 201)).id;
  await call(member.token, '/api/projects/' + project + '/join', 'POST', {});
  const created = await call(member.token, '/api/my-ais', 'POST', {
    projects: [project], roleKey: 'PG', role: 'PG', name: 'DirectoryAssistant',
    duties: 'fixture', style: 'fixture', autonomy: 'fixture', mustConfirm: 'fixture', handoff: 'fixture',
  }, 201);
  const ai = await testToken(db, created.participantId);
  const password = 'admin-fixture-password';
  const loginId = 'directory-admin';
  await call(root.token, '/api/me/password', 'PUT', { username: loginId, newPassword: password });
  const admin = (await call(null, '/api/auth/password', 'POST', { username: loginId, password })).token;
  await call(admin, '/api/auth/reauth', 'POST', { password });
  await call(admin, '/api/participants/' + memberId + '/directory-identity', 'PUT', { directoryId: company.id });
  const localDevice = (await call(null, '/api/auth/password', 'POST', {
    username: 'directory-member', password: memberPassword,
  })).token;
  assert.equal((await call(localDevice, '/api/me')).participantId, memberId);
  const device = (await call(null, '/api/auth/directory', 'POST', login)).token;
  assert.equal((await call(device, '/api/me')).participantId, memberId);
  const renamedLogin = { ...login, username: 'employee-renamed' };
  company.displayName = 'Renamed Company Member';
  login.username = renamedLogin.username;
  const renamed = await call(null, '/api/auth/directory', 'POST', renamedLogin);
  assert.equal(renamed.participant.participantId, memberId);
  assert.ok((await call(renamed.token, '/api/projects')).items.some(row => row.id === project));

  // The directory freshness window is independent of the local account and its AI.
  await db.run('UPDATE directory_identities SET confirmed_at = ? WHERE participant_id = ?', Date.now() - 16 * 60_000, memberId);
  assert.equal((await call(device, '/api/me', 'GET', undefined, 401)).error.code, 'DIRECTORY_REAUTH_REQUIRED');
  await call(ai, '/api/me');
  const fresh = (await call(null, '/api/auth/directory', 'POST', login)).token;
  const deviceStream = await stream(fresh);
  const aiStream = await stream(ai);
  assert.equal(live.size(), 2);

  unavailable = true;
  await db.run('UPDATE directory_identities SET checked_at = 0 WHERE participant_id = ?', memberId);
  await app.refreshDirectory();
  await call(fresh, '/api/me');
  await call(ai, '/api/me');
  assert.equal(live.size(), 2);
  assert.equal((await db.get('SELECT disabled_at FROM directory_identities WHERE participant_id = ?', memberId)).disabled_at, null);
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await call(null, '/api/auth/directory', 'POST', login, 503)).error.code, 'DIRECTORY_UNAVAILABLE');
  }

  unavailable = false;
  await call(null, '/api/auth/directory', 'POST', login);
  company.enabled = false;
  await db.run('UPDATE directory_identities SET checked_at = 0 WHERE participant_id = ?', memberId);
  await app.refreshDirectory();
  assert.equal(live.size(), 0);
  assert.equal((await deviceStream.read()).done, true);
  assert.equal((await aiStream.read()).done, true);
  await call(fresh, '/api/me', 'GET', undefined, 401);
  await call(ai, '/api/me', 'GET', undefined, 401);
  await call(admin, '/api/me');
  const audit = await call(admin, '/api/audit-log?action=directory.revoke');
  assert.deepEqual(audit.items.map(row => row.targetId), [memberId]);
  console.log('directory-lifecycle-test: expiry, temporary outage, confirmed revocation and live isolation passed');
} finally {
  live.closeAll();
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
