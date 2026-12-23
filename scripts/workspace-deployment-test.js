import './test-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/core.js';
import { openNodeDb } from '../src/db-node.js';
import { activateWorkspaceWrites, CLAIM_ACTIVATION_KEY } from '../src/workspace-activation.js';
import { bindWorkspaceWrites } from '../src/workspace-write-node.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-workspace-deployment-'));
const file = path.join(temp, 'switch.db');
let db;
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
  const rejected = spawnSync(process.execPath, ['server.js'], { encoding: 'utf8', timeout: 5000,
    env: { ...process.env, PROJECT_CLAIM_WRITES: '1', DATABASE_URL: 'postgres://127.0.0.1:1/aigile_fixture', DATA_DIR: temp } });
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /drain-unprovable-engine/);

  db = openNodeDb(file);
  await assert.rejects(activateWorkspaceWrites(db), /drain-unproven/);
  await db.get('SELECT COUNT(*) FROM projects');
  assert.throws(() => openNodeDb(file, { exclusive: true }), /locked|busy/i);
  db.close();
  db = openNodeDb(file, { exclusive: true });
  assert.throws(() => {
    const other = new DatabaseSync(file);
    try { other.prepare('SELECT COUNT(*) FROM projects').get(); }
    finally { other.close(); }
  }, /locked|busy/i);
  const record = await activateWorkspaceWrites(db);
  assert.equal((await db.get("SELECT project_id FROM project_identity_claims WHERE kind = 'code' AND value = 'MAIN'")).project_id, '預設專案');
  const bound = bindWorkspaceWrites(db, record);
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
  db.batch = async statements => {
    if (statements.some(([sql]) => sql.includes('UPDATE workspaces SET create_projects ='))) {
      await db.run('DELETE FROM app_settings WHERE key = ?', CLAIM_ACTIVATION_KEY);
    }
    return batch(statements);
  };
  const fenced = await call(app, token, '/api/workspace/settings', 'PUT', { createProjects: 'members' }, ws);
  assert.deepEqual([fenced.status, fenced.body.error.code], [503, 'CLAIMS_REACTIVATION_REQUIRED']);
  assert.equal((await db.get('SELECT create_projects FROM workspaces WHERE id = ?', ws)).create_projects, 'admins');
  assert.equal((await call(app, token, '/api/workspaces')).body.canCreate, false);
  db.batch = batch;
  assert.notEqual(await activateWorkspaceWrites(db), record);
  console.log('workspace-deployment-test: drift, exclusive SQLite, PostgreSQL refusal and workspace write fence passed');
} finally {
  db?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
