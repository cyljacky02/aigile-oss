import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-cross-'));
const db = await openTestDb(path.join(temp, 'cross.db'));
const app = createApp({ db, storage: dbStorage(db), config: { openJoin: '1', rateLimitPerMin: 100000 } });
const origin = 'http://localhost';
async function call(actor, url, method = 'GET', body, status = 200) {
  const response = await app(new Request(origin + url, { method, headers: {
    'Content-Type': 'application/json', ...(actor && { Authorization: 'Bearer ' + actor.token }),
    ...(actor?.workspace && { 'X-Aigile-Workspace': actor.workspace }),
  }, body: JSON.stringify(body) }), origin);
  const value = await response.json();
  assert.equal(response.status, status, `${method} ${url} ${value.error?.code || ''}`);
  return value;
}
try {
  const password = randomUUID(), username = 'owner.test';
  const join = name => call(null, '/api/join', 'POST', { name }, 201);
  await call(await join('Owner'), '/api/me/password', 'PUT', { username, newPassword: password });
  const home = await call(null, '/api/auth/password', 'POST', { username, password });
  await call(home, '/api/auth/reauth', 'POST', { password });
  const member = await join('Member'), onlyHome = await join('HomeAdmin');
  const id = member.participant.participantId, other = onlyHome.participant.participantId;
  await call(home, `/api/participants/${other}/workspace-role`, 'PUT', { role: 'admin' });
  const { id: workspace } = await call(home, '/api/workspaces', 'POST', { name: 'Beta' }, 201);
  const beta = { ...home, workspace }, guest = { ...member, workspace };
  const add = participantId => call(beta, `/api/workspaces/${workspace}/members`, 'POST', { participantId });
  await add(id); await add(other);
  const project = async (actor, name, visibility) => (await call(actor, '/api/projects', 'POST', { name, visibility }, 201)).id;
  const open = await project(beta, 'Visible');
  await project(beta, 'Secret', 'private');
  await project(home, 'PrivateHome', 'private');
  const matrix = (actor, changes, status) => call(actor, '/api/members/matrix', 'PUT', { changes }, status);
  const set = (actor, crossRole) => matrix(actor, [{ id, crossRole }]);
  const list = async actor => (await call(actor, '/api/projects')).items.map(x => x.id).sort();
  const enabled = async actor => (await call(actor, '/api/projects')).crossRoleIds.includes(id);
  const original = await list(member);
  await set(beta, true);
  assert.equal(await enabled(guest), true);
  assert.equal(await enabled(member), false);
  assert.deepEqual(await list(member), original);
  assert.deepEqual(await list(guest), [open]);
  await matrix({ ...onlyHome, workspace }, [{ id, crossRole: false }], 403);
  await matrix(beta, [{ id, crossRole: false }, { id: 'missing', crossRole: true }], 404);
  await matrix(beta, [{ id, projects: [] }], 400);
  assert.equal(await enabled(guest), true);
  const future = await project(beta, 'Future');
  await project(beta, 'NewPrivate', 'private');
  assert.deepEqual(await list(guest), [open, future].sort());
  await set(beta, false);
  assert.equal(await enabled(guest), false);
  await project(beta, 'AfterOff');
  await call(beta, `/api/projects/${future}/archive`, 'POST');
  await set(home, true);
  await call(beta, `/api/projects/${future}/unarchive`, 'POST');
  assert.equal(await enabled(member), true);
  assert.equal(await enabled(guest), false);
  assert.deepEqual(await list(guest), [open, future].sort());
  assert.ok(!(await call(member, '/api/projects')).items.some(p => p.name === 'PrivateHome'));
  await set(beta, true);
  await call(beta, `/api/participants/${id}/remove`, 'POST', {});
  await add(id);
  assert.equal(await enabled(guest), false);
  assert.equal(await enabled(member), true);
  console.log('workspace-cross-role-test: scoped grants, future projects, private projects, removal and atomic failures passed');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
