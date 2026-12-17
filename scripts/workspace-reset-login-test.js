import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-reset-'));
const db = await openTestDb(path.join(temp, 'reset.db'));
const app = createApp({ db, storage: dbStorage(db), config: { rateLimitPerMin: 100000 } });
const origin = 'http://localhost';
async function call(actor, url, method = 'GET', body, status = 200) {
  const response = await app(new Request(origin + url, {
    method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
      ...(actor?.workspace ? { 'X-Aigile-Workspace': actor.workspace } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), origin);
  const result = await response.json();
  assert.equal(response.status, status, `${method} ${url} ${result.error?.code ?? ''}`);
  return result;
}
const id = actor => actor.participant.participantId;
const join = name => call(null, '/api/join', 'POST', { name }, 201);
const reset = (actor, target, status) => call(actor, `/api/participants/${id(target)}/reset-login`, 'POST', {}, status);
const entry = async (actor, target) => (await call(actor, '/api/roster')).members.find(p => p.participantId === id(target));
const redeem = (invite, status, fields = {}) => call(null, '/api/auth/invite', 'POST', { token: invite.token, ...fields }, status);
try {
  const owner = await join('Owner'), manager = await join('Manager'), shared = await join('Shared'), local = await join('Local');
  const password = crypto.randomUUID();
  await call(owner, '/api/me/password', 'PUT', { username: 'owner', newPassword: password });
  const admin = await call(null, '/api/auth/password', 'POST', { username: 'owner', password });
  await call(admin, '/api/auth/reauth', 'POST', { password });
  await call(admin, `/api/participants/${id(manager)}/workspace-role`, 'PUT', { role: 'admin' });
  const workspace = (await call(admin, '/api/workspaces', 'POST', { name: 'Beta' }, 201)).id;
  const beta = { ...admin, workspace }, delegated = { ...manager, workspace };
  await db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'admin')", workspace, id(manager));
  await call(shared, '/api/me/password', 'PUT', { username: 'shared', newPassword: password });
  const invite = await call(beta, '/api/invites', 'POST', { name: 'BetaShared', projects: [] }, 201);
  const device = await redeem(invite, 200, { account: true, username: 'shared', password, name: 'BetaShared' });
  assert.equal(id(device), id(shared));
  await db.run("INSERT INTO app_settings (key, value) VALUES (?, '1')", 'relogin:' + id(shared));
  const flagged = await entry(beta, shared);
  assert.deepEqual(flagged.memberships, []);
  assert.equal(flagged.needsLogin, true);
  assert.equal(flagged.canResetLogin, true);
  assert.equal((await entry({ ...device, workspace }, shared)).needsLogin, undefined);
  assert.equal((await entry(delegated, shared)).canResetLogin, false);
  assert.equal((await entry(manager, shared)).canResetLogin, false);
  assert.equal((await entry(manager, owner)).canResetLogin, false);
  await reset(manager, owner, 403);
  await reset(manager, shared, 403);
  await reset(delegated, shared, 403);
  await reset(beta, local, 404);
  await reset(beta, admin, 400);
  assert.equal((await entry(admin, shared)).needsLogin, true);
  await call(shared, '/api/me');
  await call({ ...device, workspace }, '/api/me');
  const previous = await call(null, '/api/auth/password', 'POST', { username: 'shared', password });
  const link = await reset(beta, shared);
  await call(delegated, `/api/invites/${link.invite.id}/regenerate`, 'POST', {}, 403);
  await call(shared, '/api/me', 'GET', undefined, 401);
  await call({ ...device, workspace }, '/api/me', 'GET', undefined, 401);
  await call(previous, '/api/me', 'GET', undefined, 401);
  await call(null, '/api/auth/password', 'POST', { username: 'shared', password }, 400);
  assert.equal((await entry(beta, shared)).needsLogin, undefined);
  const peek = await call(null, '/api/auth/invite/peek', 'POST', { token: link.token });
  assert.equal(peek.kind, 'reset');
  assert.equal(peek.workspace.id, workspace);
  assert.equal(peek.name, 'BetaShared');
  const recovered = await redeem(link, 200, { username: 'recovered', password, passwordAgain: password });
  assert.equal(id(recovered), id(shared));
  assert.equal(recovered.workspace.id, workspace);
  assert.equal((await call({ ...recovered, workspace }, '/api/me')).name, 'BetaShared');
  assert.equal((await call({ ...recovered, workspace: 'default' }, '/api/me')).name, 'Shared');
  await redeem(link, 400);
  assert.equal(id(await call(null, '/api/auth/password', 'POST', { username: 'recovered', password })), id(shared));

  const nativeInvite = await call(beta, '/api/invites', 'POST', { name: 'BetaOnly', projects: [] }, 201);
  const native = await redeem(nativeInvite, 200, { username: 'beta-only', password, passwordAgain: password });
  assert.equal((await entry(delegated, native)).canResetLogin, true);
  await reset(admin, native, 404);
  assert.equal(id(await redeem(await reset(delegated, native))), id(native));
  await db.run("UPDATE participants SET status = 'disabled' WHERE id = ?", id(native));
  await reset(beta, native, 404);
  assert.equal((await entry(manager, local)).canResetLogin, true);
  assert.equal(id(await redeem(await reset(manager, local))), id(local));
  const original = await reset(admin, local);
  const pending = await call(manager, `/api/invites/${original.invite.id}/regenerate`, 'POST', {});
  await db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'member')", workspace, id(local));
  assert.equal((await call(null, '/api/auth/invite/peek', 'POST', { token: pending.token })).valid, false);
  await redeem(pending, 400);
  const pendingBeta = await reset(beta, local);
  await db.run("UPDATE workspace_members SET role = 'removed' WHERE workspace_id = ? AND participant_id = ?", workspace, id(local));
  await redeem(pendingBeta, 400);
  await reset(beta, local, 404);
  await db.run('INSERT INTO directory_identities (scope, directory_id, participant_id, display_name, confirmed_at) VALUES (?,?,?,?,?)',
    'test', crypto.randomUUID(), id(shared), 'Shared', Date.now());
  assert.equal((await entry(beta, shared)).canResetLogin, false);
  await reset(beta, shared, 403);
  console.log('workspace-reset-login-test: roster, denial, redemption and scope changes passed');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
