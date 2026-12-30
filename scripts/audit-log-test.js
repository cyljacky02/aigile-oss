import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';
import { appCaller } from './test-call.js';
import { adminSession } from './test-admin.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-audit-log-'));
const db = await openTestDb(path.join(temp, 'audit.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000' } });
const call = appCaller(app);
const ok = (result, status = 200) => {
  assert.equal(result.status, status, JSON.stringify(result.body));
  return result.body;
};

try {
  const owner = ok(await call(null, '/api/join', 'POST', { name: '稽核管理員' }), 201);
  const member = ok(await call(null, '/api/join', 'POST', { name: '一般成員' }), 201);
  const admin = await adminSession(call, owner.token);
  const ownerId = owner.participant.participantId;
  const target = ok(await call(null, '/api/join', 'POST', { name: 'AuditTarget' }), 201);
  const targetId = target.participant.participantId;
  const rolePath = '/api/participants/' + targetId + '/workspace-role';
  const auditPath = '/api/audit-log?action=workspace.admin_role&actorId=' + ownerId;

  ok(await call(admin.token, rolePath, 'PUT', { role: 'admin' }));
  const first = ok(await call(admin.token, auditPath + '&limit=10'));
  assert.deepEqual(first.items.map(({ actorId, targetId, project, detail }) => ({ actorId, targetId, project, detail })), [
    { actorId: ownerId, targetId, project: null,
      detail: { role: 'admin' } },
  ]);
  assert.ok(!Number.isNaN(Date.parse(first.items[0].at)));

  ok(await call(admin.token, rolePath, 'PUT', { role: 'admin' }));
  assert.equal(ok(await call(admin.token, auditPath + '&limit=10')).items.length, 1, 'same setting does not add another audit event');
  ok(await call(admin.token, rolePath, 'PUT', { role: 'member' }));
  const page = ok(await call(admin.token, auditPath + '&limit=1'));
  assert.equal(page.items[0].detail.role, 'member');
  assert.equal(page.nextBefore, page.items[0].id);
  const next = ok(await call(admin.token, auditPath + '&limit=1&before=' + page.nextBefore));
  assert.deepEqual(next.items.map(item => item.id), [first.items[0].id]);

  assert.equal((await call(member.token, '/api/audit-log')).status, 403, 'ordinary members cannot read the administrative audit');
  assert.equal((await call(null, '/api/audit-log')).status, 401, 'anonymous callers cannot read the administrative audit');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal((await call(admin.token, '/api/audit-log', method, {})).status, 404, `${method} collection is absent`);
    assert.equal((await call(admin.token, '/api/audit-log/1', method, {})).status, 404, `${method} item is absent`);
  }
  assert.equal(ok(await call(admin.token, auditPath + '&limit=10')).items.length, 2, 'audit events remain append-only');

  // Query contract: lenient paging values, empty filters ignored, unparseable dates rejected, project check before date check
  ok(await call(admin.token, rolePath, 'PUT', { role: 'admin' }));
  const all = ok(await call(admin.token, '/api/audit-log?limit=100'));
  assert.ok(all.items.length > 2 && all.nextBefore === null);
  assert.deepEqual(Object.keys(all.items[0]), ['id', 'action', 'actorId', 'project', 'targetId', 'at', 'detail']);
  const ids = async query => ok(await call(admin.token, '/api/audit-log?' + query)).items.map(item => item.id);
  const everything = all.items.map(item => item.id);
  for (const query of ['limit=100&before=abc', 'limit=100&before=-1', 'limit=999', 'limit=0', 'limit=abc', 'limit=', 'limit=100&project=&action=&actorId=&from=&until=&before=', 'limit=100&unknown=1']) {
    assert.deepEqual(await ids(query), everything, query);
  }
  assert.deepEqual(await ids('limit=-5'), everything.slice(0, 1), 'a negative limit reads one row');
  assert.deepEqual(await ids('limit=2.9'), everything.slice(0, 2));
  assert.deepEqual(await ids('limit=1&limit=2'), everything.slice(0, 1), 'the first repeated value wins');
  const day = 86_400_000, yesterday = new Date(Date.now() - day).toISOString(), tomorrow = new Date(Date.now() + day).toISOString();
  assert.deepEqual(await ids(`limit=100&from=${yesterday}&until=${tomorrow}`), everything);
  assert.deepEqual(await ids(`limit=100&from=${tomorrow}`), []);
  assert.deepEqual(await ids(`limit=100&until=${yesterday.slice(0, 10)}`), []);
  assert.deepEqual(await ids(`limit=100&from=${encodeURIComponent(all.items.at(-1).at)}&until=${encodeURIComponent(all.items.at(-1).at)}`), [], 'until is exclusive');
  for (const query of ['from=nope', 'until=nope']) {
    const bad = await call(admin.token, '/api/audit-log?' + query);
    assert.deepEqual([bad.status, bad.body], [400, { error: { code: 'INVALID_REQUEST', message: '稽核查詢的日期格式錯誤' } }]);
  }
  const missing = await call(admin.token, '/api/audit-log?project=elsewhere&from=nope');
  assert.deepEqual([missing.status, missing.body], [404, { error: { code: 'NOT_FOUND', message: '找不到這筆資料' } }]);
  assert.equal((await call(member.token, '/api/audit-log?from=nope')).status, 403, 'permission is checked before the query');
  assert.equal((await call(admin.token, '/api/audit-log/')).status, 404);

  // Broken percent encoding is read the way URLSearchParams reads it, and + is a space
  for (const [action, query] of [['\uFFFD', '%FF'], ['100%', '100%'], ['a b', 'a+b'], ['稽核', encodeURIComponent('稽核')]]) {
    await db.run("INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES ('default', NULL, ?, ?, 'x', '{}', ?)", ownerId, action, new Date().toISOString());
    assert.equal((await ids('action=' + query)).length, 1, query);
  }

  // Another workspace's events and projects stay invisible, even by direct filter
  await db.run("INSERT INTO workspaces (id, name) VALUES ('ws_other', 'Other')");
  await db.run("INSERT INTO projects (id, name, workspace_id, created_at) VALUES ('prj_other', 'Other', 'ws_other', ?)", new Date().toISOString());
  for (const workspace of ['ws_other', 'default']) {
    await db.run("INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES (?, 'prj_other', ?, 'test.foreign', 'x', '{}', ?)", workspace, ownerId, new Date().toISOString());
  }
  assert.deepEqual(await ids('action=test.foreign'), []);
  assert.equal((await call(admin.token, '/api/audit-log?project=prj_other')).status, 404);

  console.log('audit-log-test: workspace role events, no-op suppression, filters, paging and append-only access passed');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
