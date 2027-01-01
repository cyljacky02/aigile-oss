import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { activateWorkspaceWrites, CLAIM_ACTIVATION_KEY } from '../src/projects/workspace-activation.ts';
import { bindWorkspaceWrites } from '../src/node/workspace-write.ts';
import { openTestDb } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-workspace-deployment-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
const config = { openJoin: '1', rateLimitPerMin: '100000' };
async function call(app, token, url, method = 'GET', body, workspace) {
  const response = await app(new Request('http://localhost' + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(workspace ? { 'X-Aigile-Workspace': workspace } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), 'http://localhost');
  return { status: response.status, body: await response.json() };
}

try {
  await assert.rejects(activateWorkspaceWrites(db), /drain-unproven/);
  db.exclusive = true; // 伺服器拿到獨占鎖後才會設（server-lock-test）
  { // 每個專案登記代號和網址英文名（含舊代號、專案編號）；清除過的不登記；對不起來就整個不啟用
    const claims = async () => (await db.all('SELECT kind, value, project_id FROM project_identity_claims ORDER BY kind, value')).map(row => `${row.kind} ${row.value} ${row.project_id}`);
    const settings = async () => Object.fromEntries((await db.all("SELECT key, value FROM app_settings WHERE key LIKE 'pcode%' OR key LIKE 'slug%' ORDER BY key")).map(row => [row.key, row.value]));
    const revision = async () => (await db.get("SELECT revision FROM workspaces WHERE id = 'default'")).revision;
    const save = (key, value) => db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
    await db.run("INSERT INTO projects (id, name, created_at, deleted_at, purged_at) VALUES ('prj_One', 'One', '2026-02-01', NULL, NULL), ('prj_two', 'Two', '2026-02-02', 'x', NULL), ('prj_gone', 'Gone', '2026-02-03', 'x', 'x')");
    for (const [key, value] of [['slug:prj_One', 'Main-Site'], ['pcode:prj_two', 'TWO'], ['pcodeold:OLD', 'prj_two'], ['pcodeold:GONE', 'prj_gone'], ['pcodeold:x', 'prj_two'], ['pcodes', 'x']]) await save(key, value);
    await db.run("INSERT INTO project_identity_claims (kind, value, project_id) VALUES ('code', 'STALE', 'x')");
    await save('restore_state', 'x'); await assert.rejects(activateWorkspaceWrites(db), /restore-in-progress/); await db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
    const before = await revision(), record = await activateWorkspaceWrites(db);
    assert.deepEqual(await claims(), ['code MAIN 預設專案', 'code MAINA prj_One', 'code OLD prj_two', 'code SECO 第二專案', 'code TWO prj_two', 'slug main 預設專案', 'slug main-site prj_One', 'slug prj_one prj_One', 'slug prj_two prj_two', 'slug second 第二專案', 'slug 第二專案 第二專案', 'slug 預設專案 預設專案']);
    assert.deepEqual(await settings(), { 'pcode:prj_One': 'MAINA', 'pcode:prj_two': 'TWO', 'pcode:第二專案': 'SECO', 'pcode:預設專案': 'MAIN', 'pcodeold:GONE': 'prj_gone', 'pcodeold:OLD': 'prj_two', 'pcodeold:x': 'prj_two', pcodes: 'x', 'slug:prj_One': 'Main-Site' });
    assert.deepEqual([await revision(), Object.keys(JSON.parse(record)), JSON.parse(record).mode, (await db.get('SELECT value FROM app_settings WHERE key = ?', CLAIM_ACTIVATION_KEY)).value], [before + 1, ['id', 'at', 'mode'], 'postgres-lock', record]);
    { // 還有寫入正在做（拿著共用的還原鎖）：等它結束才啟用
      const writer = await db.pool.connect(); await writer.query('BEGIN'); await writer.query('SELECT pg_advisory_xact_lock_shared(764138, hashtext(current_schema()))'); let isDone = false; const waiting = activateWorkspaceWrites(db).then(() => { isDone = true; });
      while (!await db.get('SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid)) LIMIT 1', writer.processID)) { assert.ok(!isDone, '沒有等進行中的寫入'); await new Promise(resolve => setTimeout(resolve, 10)); }
      await writer.query('COMMIT'); writer.release(); await waiting;
    }
    await save('slug:prj_two', 'MAIN'); await assert.rejects(activateWorkspaceWrites(db), /reconcile-failed/); assert.equal((await claims()).length, 12, '原本登記的還在');
    await db.run("ALTER TABLE project_identity_claims ADD CONSTRAINT stop_here CHECK (value <> 'two-site')"); await save('slug:prj_two', 'two-site'); await assert.rejects(activateWorkspaceWrites(db), /stop_here/); assert.equal((await claims()).length, 12); await db.run('ALTER TABLE project_identity_claims DROP CONSTRAINT stop_here');
    await db.run("DELETE FROM projects WHERE id LIKE 'prj\\_%'"); await db.run("DELETE FROM app_settings WHERE key LIKE 'pcode%' OR key LIKE 'slug%'");
  }
  const record = await activateWorkspaceWrites(db);
  assert.equal((await db.get("SELECT project_id FROM project_identity_claims WHERE kind = 'code' AND value = 'MAIN'")).project_id, '預設專案');
  const bound = bindWorkspaceWrites(db, () => record);
  const app = createApp({ db: bound.db, docText: '', config,
    workspaceDeployment: { selection: true, claimActivation: record, withinWorkspaceWrite: bound.withinWrite } });
  const password = 'fixture-workspace-deployment';
  const signup = await call(app, null, '/api/join', 'POST', { name: 'WorkspaceOwner', username: 'workspace-owner', password, passwordAgain: password });
  assert.equal(signup.status, 201, JSON.stringify(signup.body));
  const device = await call(app, null, '/api/auth/password', 'POST', { username: 'workspace-owner', password });
  const token = device.body.token;
  assert.ok(token);
  assert.equal((await call(app, token, '/api/auth/reauth', 'POST', { password })).status, 200);
  assert.equal((await call(app, token, '/api/workspaces')).body.canCreate, true);
  const newWorkspace = await call(app, token, '/api/workspaces', 'POST', { name: 'Second Workspace' });
  assert.equal(newWorkspace.status, 201, JSON.stringify(newWorkspace.body));
  const ws = newWorkspace.body.id;

  const readOnly = createApp({ db, docText: '', config,
    workspaceDeployment: { selection: true } });
  assert.equal((await call(readOnly, null, '/api/health')).body.workspaceWrites.claimActivation, 'inactive');
  assert.equal((await call(readOnly, token, '/api/workspace/settings', 'GET', undefined, ws)).status, 200);
  assert.equal((await call(readOnly, token, '/api/workspace/settings', 'PUT', { createProjects: 'members' }, ws)).body.error.code, 'WORKSPACE_NOT_SUPPORTED');
  const off = createApp({ db, docText: '', config, workspaceDeployment: { selection: false } });
  assert.equal((await call(off, token, '/api/workspace/settings', 'GET', undefined, ws)).status, 404);

  const batch = db.batch;
  db.batch = async (statements, options) => {
    if (statements.some(([sql]) => (sql.text ?? sql).replaceAll('"', '').toLowerCase().includes('update workspaces set create_projects ='))) {
      await db.run('DELETE FROM app_settings WHERE key = ?', CLAIM_ACTIVATION_KEY);
    }
    return batch(statements, options);
  };
  const fenced = await call(app, token, '/api/workspace/settings', 'PUT', { createProjects: 'members' }, ws);
  assert.deepEqual([fenced.status, fenced.body.error.code], [503, 'CLAIMS_REACTIVATION_REQUIRED']);
  assert.equal((await db.get('SELECT create_projects FROM workspaces WHERE id = ?', ws)).create_projects, 'admins');
  // 刪除啟用記錄的那一句也跟著請求一起回復
  assert.equal((await call(app, token, '/api/workspaces')).body.canCreate, true);
  db.batch = batch;
  assert.notEqual(await activateWorkspaceWrites(db), record);
  console.log('workspace-deployment-test: drift, activation and workspace write fence passed');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
