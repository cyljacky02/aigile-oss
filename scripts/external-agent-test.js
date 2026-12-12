// External identities use the owner's workspace but have no local credentials or model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';
import { appCaller } from './test-call.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-external-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1' } });
const call = appCaller(app);
const join = async name => (await call(null, '/api/join', 'POST', { name, role: 'PG' })).body;
const project = '預設專案';
const input = { runtime: 'external', name: 'Planner', projects: [project] };

try {
  const owner = await join('Owner');
  const created = await call(owner.token, '/api/my-ais', 'POST', input);
  assert.equal(created.status, 201, created.body.error?.message);
  const ai = created.body;
  assert.ok(ai.participantId && ai.participantId !== owner.participant.participantId);
  const mine = await call(owner.token, '/api/my-ais');
  assert.equal(mine.body.items.length, 1);
  for (const item of [ai, mine.body.items[0]]) {
    assert.equal(item.participantId, ai.participantId);
    assert.equal(item.name, 'Planner');
    assert.equal(item.memberType, 'ai');
    assert.equal(item.ownerParticipantId, owner.participant.participantId);
    assert.equal(item.ownerName, 'Owner');
    assert.equal(item.workspaceId, 'default');
    assert.deepEqual(item.projects, [project]);
    assert.equal(item.external.connection, 'disconnected');
    assert.equal(item.isOnline, false);
    assert.ok(!item.token && !item.tokenExpired && !item.cloud && !item.standby);
  }
  console.log('External identity: created and reopened without credentials');

  const agent = '/api/my-ais/' + ai.participantId;
  const peer = await join('Peer');
  assert.deepEqual((await call(peer.token, '/api/my-ais')).body.items, []);
  assert.equal((await call(peer.token, agent + '/disable', 'POST')).status, 404);
  for (const [method, suffix] of [
    ['POST', '/reissue'], ['GET', '/onboarding'], ['POST', '/onboarding'], ['POST', '/onboarding-link'],
    ['POST', '/launch'], ['PUT', '/grants'], ['PATCH', ''],
  ]) {
    const result = await call(owner.token, agent + suffix, method, method === 'GET' ? undefined : {});
    assert.ok([404, 409].includes(result.status), method + ' ' + suffix + ': ' + result.status);
    assert.ok(!result.body.token && !result.body.url);
  }
  assert.ok(!(await call(owner.token, '/api/launcher')).body.ais[ai.participantId]);
  assert.equal((await call(owner.token, agent + '/disable', 'POST')).body.status, 'disabled');
  assert.equal((await call(owner.token, '/api/my-ais')).body.items[0].status, 'disabled');
  assert.equal((await call(owner.token, agent + '/enable', 'POST')).body.status, 'disconnected');
  const assigned = await call(owner.token, '/api/cards', 'POST', { requestId: 'assign', title: 'Work', project, ownerId: ai.participantId });
  assert.ok([400, 403, 404].includes(assigned.status), 'cannot dispatch to a disconnected agent');
  console.log('External identity: owner-only controls, no local setup or dispatch');

  const peerId = peer.participant.participantId;
  const other = '第二專案';
  assert.equal((await call(owner.token, '/api/participants/' + peerId + '/projects', 'PUT', { projects: [project, other] })).status, 200);
  const hidden = await call(owner.token, '/api/projects', 'POST', { name: 'HiddenProject', visibility: 'private' });
  assert.equal(hidden.status, 201);
  const member = (projects, extra = {}) => call(peer.token, '/api/my-ais', 'POST', { ...input, name: 'Helper', projects, ...extra });
  for (const projects of [undefined, [], ['missing'], [project, hidden.body.id]]) {
    const result = await member(projects);
    assert.ok([400, 403].includes(result.status));
    assert.ok(!result.text.includes('HiddenProject') && !result.text.includes(hidden.body.id), 'unknown projects never disclose names or IDs');
  }
  const changed = await call(owner.token, '/api/members/matrix', 'PUT', { changes: [{ id: peerId, readOnlyIn: [other] }] });
  assert.equal(changed.status, 200);
  assert.equal((await member([project, other])).body.error.code, 'READ_ONLY');
  assert.deepEqual((await call(peer.token, '/api/my-ais')).body.items, []);
  const own = await member([project], { ownerParticipantId: ai.ownerParticipantId, workspaceId: 'fake' });
  assert.equal(own.status, 201);
  assert.equal(own.body.ownerParticipantId, peerId);
  assert.equal(own.body.workspaceId, 'default');
  assert.equal((await member([project])).status, 409);
  const local = await call(peer.token, '/api/my-ais', 'POST', { name: 'Local', projects: [project], roleKey: 'PG', role: 'PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' });
  assert.ok(local.body.token);
  assert.equal((await call(local.body.token, '/api/my-ais', 'POST', input)).status, 403);
  assert.equal((await call(local.body.token, '/api/me')).status, 200);
  console.log('External identity: only explicit, writable projects of the authenticated human');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
