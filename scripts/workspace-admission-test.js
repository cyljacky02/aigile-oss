import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb, TEST_PG_URL } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-admission-'));
const dbPath = path.join(temp, 'workspace.db');
const db = await openTestDb(dbPath);
const directoryUser = { id: 'c6e04b50-5eed-40c9-b3f3-c4de33ad37f6', displayName: 'Directory User', enabled: true };
const directory = {
  scope: 'local-test',
  allowInsecureHttp: true,
  async lookupByLogin(login) { return login === 'company' ? directoryUser : null; },
  async verify({ login, password }) { return login === 'company' && password === 'directory-test' ? directoryUser : null; },
};
const live = createLiveHub();
const serve = () => createApp({ db, live, storage: dbStorage(db), config: { directory, rateLimitPerMin: 100000 } });
const app = serve();
const twin = serve(); // 同一個資料庫的另一個伺服器：同一個伺服器裡的寫入會排隊，兩個才會真的同時到資料庫
const origin = 'http://localhost';
const request = (actor, url, method = 'GET', body, server = app) => server(new Request(origin + url, {
  method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}),
    ...(actor?.workspace ? { 'X-Aigile-Workspace': actor.workspace } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
}), origin);
async function call(actor, url, method = 'GET', body, status = 200, server = app) {
  const response = await request(actor, url, method, body, server);
  const value = await response.json();
  assert.equal(response.status, status, method + ' ' + url + ' ' + JSON.stringify(value));
  return value;
}
const id = actor => actor.participant.participantId;
const join = name => call(null, '/api/join', 'POST', { name }, 201);

async function queueApprovals(workspace, operations, beforeCommit) {
  const { default: pg } = await import('pg');
  const { assertTestPgUrl, testSchemaFor } = await import('../src/node/db-pg.ts');
  const locker = new pg.Client({ connectionString: assertTestPgUrl(TEST_PG_URL) });
  const runBatch = db.batch;
  const writing = Promise.withResolvers();
  let concurrent, reached = 0;
  await locker.connect();
  try {
    await locker.query(`SET search_path TO ${testSchemaFor(dbPath)}`);
    await locker.query('BEGIN');
    await locker.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspace]);
    db.batch = function (statements, options) {
      if (statements.some(([, args]) => args.includes('project.creation_approve')) && ++reached === 1) writing.resolve(); // 一次一個在寫：第二個要等第一個提交
      return runBatch.call(this, statements, options);
    };
    const requests = operations.map(operation => operation());
    concurrent = Promise.all(requests);
    await Promise.race([writing.promise,
      ...requests.map(result => result.then(() => { throw new Error('核准請求在取得工作區列鎖前就完成'); }))]);
    await beforeCommit?.(locker);
    await locker.query('COMMIT');
    return await concurrent;
  } finally {
    db.batch = runBatch;
    await locker.end();
    await concurrent?.catch(() => {});
  }
}

try {
  const legacyAdmin = await join('PlatformAdmin');
  const password = 'workspace-admission-pass';
  await call(legacyAdmin, '/api/me/password', 'PUT', { username: 'platform-admin', newPassword: password });
  const admin = await call(null, '/api/auth/password', 'POST', { username: 'platform-admin', password });
  await call(admin, '/api/auth/reauth', 'POST', { password });
  const existing = await join('Existing');
  const homeManager = await join('HomeManager');
  await call(admin, '/api/participants/' + id(homeManager) + '/workspace-role', 'PUT', { role: 'admin' });
  const workspace = await call(admin, '/api/workspaces', 'POST', { name: 'Beta' }, 201);
  const betaAdmin = { ...admin, workspace: workspace.id }, home = { ...admin, workspace: 'default' };
  const project = (await call(betaAdmin, '/api/projects', 'POST', { name: 'BetaProject' }, 201)).id;
  await call(existing, '/api/me/password', 'PUT', { username: 'existing', newPassword: 'existing-test-password' });

  await call(admin, '/api/platform/settings', 'PUT', { fileTtlHours: 6 });
  await call(homeManager, '/api/platform/settings', 'GET', undefined, 403);
  await call(homeManager, '/api/platform/settings', 'PUT', { fileTtlHours: 72 }, 403);
  assert.equal((await call(home, '/api/file-ttl')).hours, 6);
  assert.equal((await call(betaAdmin, '/api/file-ttl', 'PUT', { hours: 72 })).workspaceHours, 72);
  assert.equal((await call(betaAdmin, '/api/me')).fileTtlHours, 72);
  assert.equal((await call(home, '/api/me')).fileTtlHours, 6);
  assert.equal((await call(betaAdmin, '/api/file-ttl', 'PUT', { hours: null })).hours, 6);
  assert.equal((await call(home, '/api/file-ttl', 'PUT', { hours: 168 })).workspaceHours, 168);
  assert.equal((await call(admin, '/api/platform/settings')).fileTtl.hours, 6);

  const invite = await call(betaAdmin, '/api/invites', 'POST', {
    name: 'ExistingBeta', projects: [{ project, role: 'viewer', title: 'QA' }],
  }, 201);
  assert.ok(!(await call(admin, '/api/invites')).items.some(item => item.id === invite.invite.id));
  const peek = await call(null, '/api/auth/invite/peek', 'POST', { token: invite.token });
  assert.equal(peek.groupName, workspace.name);
  assert.deepEqual(peek.presets.map(({ project, role, title }) => ({ project, role, title })), [{ project, role: 'viewer', title: 'QA' }]);
  const accept = { token: invite.token, account: true, username: 'existing', password: 'existing-test-password' };
  const conflict = await call(null, '/api/auth/invite', 'POST', { ...accept, name: 'PlatformAdmin' }, 409);
  assert.equal(conflict.error.code, 'NAME_TAKEN');
  assert.match(conflict.error.suggestion, /^PlatformAdmin-/);
  const accepted = await call(null, '/api/auth/invite', 'POST', { ...accept, name: conflict.error.suggestion });
  assert.equal(accepted.workspace.id, workspace.id);
  assert.equal(id(accepted), id(existing));
  assert.equal((await call({ token: accepted.token }, '/api/me')).name, 'Existing');
  const betaExisting = { ...accepted, workspace: workspace.id };
  assert.equal((await call(betaExisting, '/api/me')).name, conflict.error.suggestion);
  const entry = (await call(betaAdmin, '/api/roster')).members.find(item => item.participantId === id(existing));
  assert.deepEqual(entry.memberships.map(item => [item.project, item.role, item.title]), [[project, 'viewer', 'QA']]);
  await call(null, '/api/auth/invite', 'POST', { ...accept, name: 'AnotherName' }, 400);

  const companyInvite = await call(betaAdmin, '/api/invites', 'POST', {
    name: 'CompanyBeta', directoryLogin: 'company', projects: [{ project, role: 'member', title: 'PG' }],
  }, 201);
  assert.equal((await call(null, '/api/auth/invite/peek', 'POST', { token: companyInvite.token })).kind, 'directory');
  const companyJoin = await call(null, '/api/auth/invite', 'POST', { token: companyInvite.token, username: 'company', password: 'directory-test' });
  assert.equal(companyJoin.workspace.id, workspace.id);
  const company = { ...companyJoin, workspace: workspace.id };
  assert.equal((await call(company, '/api/me')).name, 'CompanyBeta');
  const relogin = await call(null, '/api/auth/directory', 'POST', { username: 'company', password: 'directory-test' });
  assert.equal(id(relogin), id(company));
  const third = await call(admin, '/api/workspaces', 'POST', { name: 'Gamma' }, 201);
  const thirdAdmin = { ...admin, workspace: third.id };
  const companyAgain = await call(thirdAdmin, '/api/invites', 'POST', { name: 'CompanyGamma', directoryLogin: 'company' }, 201);
  assert.equal((await call(relogin, '/api/auth/invite/peek', 'POST', { token: companyAgain.token })).directorySession, true);
  const linked = await call(relogin, '/api/auth/invite', 'POST', { token: companyAgain.token, directorySession: true, name: 'CompanyGamma' });
  assert.equal(id(linked), id(company));
  const gammaCompany = { ...linked, workspace: third.id };
  assert.equal((await call(gammaCompany, '/api/me')).name, 'CompanyGamma');

  const requests = '/api/project-creation-requests';
  await call(betaAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  const stream = (await request(betaAdmin, '/api/live')).body.getReader();
  await stream.read();
  const first = await call(company, requests, 'POST', { requestId: 'request-1', name: 'FirstRequest' }, 201);
  assert.match(new TextDecoder().decode((await stream.read()).value), /event: project-creation-requests/);
  await stream.cancel();
  const second = await call(company, requests, 'POST', { requestId: 'request-2', name: 'SecondRequest' }, 201);
  const review = requests + '?scope=review&state=pending&limit=1';
  const page = await call(betaAdmin, review);
  assert.equal(page.pendingTotal, 2);
  assert.equal(page.items.length, 1);
  assert.ok(page.nextCursor);
  const next = await call(betaAdmin, review + '&cursor=' + page.nextCursor);
  assert.deepEqual(new Set([page.items[0].id, next.items[0].id]), new Set([first.id, second.id]));
  assert.equal(next.nextCursor, null);
  await call(company, review, 'GET', undefined, 403);
  const secondaryRole = '/api/participants/' + id(company) + '/workspace-role';
  await call(betaAdmin, secondaryRole, 'PUT', { role: 'admin' });
  const checkBetaAdmins = async () => {
    const roster = await call(betaAdmin, '/api/roster');
    const expected = roster.members.filter(m => m.workspaceRole === 'admin').map(m => m.participantId);
    assert.deepEqual(new Set((await call(betaAdmin, '/api/projects')).adminIds), new Set(expected), '管理員名單應符合目前工作區');
  };
  const dmSettings = `/api/projects/${project}/dm`;
  await call(company, dmSettings, 'PUT', { on: false });
  await checkBetaAdmins();
  assert.equal((await call(company, review)).pendingTotal, 2);
  await call(betaAdmin, secondaryRole, 'PUT', { role: 'member' });
  await checkBetaAdmins();
  await call(company, dmSettings, 'PUT', { on: false }, 403);
  // 同一人僅在預設區升權，不能改變他在 Beta 的角色與專案權限。
  const homeRole = '/api/participants/' + id(existing) + '/workspace-role';
  await call(admin, homeRole, 'PUT', { role: 'admin' });
  await checkBetaAdmins();
  await call(betaExisting, dmSettings, 'PUT', { on: false }, 403);
  await call(admin, homeRole, 'PUT', { role: 'member' });
  await call(company, review, 'GET', undefined, 403);
  assert.equal((await call(company, requests + '?scope=mine')).items.length, 2);
  assert.equal((await call(admin, review)).pendingTotal, 0);
  await call(company, requests + '/' + first.id + '/withdraw', 'POST');
  assert.equal((await call(betaAdmin, review)).pendingTotal, 1);
  const writeBatch = db.batch;
  let cancellationTried = false;
  db.batch = statements => writeBatch.call(db, statements.map(statement => {
    const [sql, args] = statement;
    if (!/^update "project_creation_requests" set/.test(sql.text) || !args.includes('cancelled') || !args.includes('工作區政策已改變')) return statement;
    cancellationTried = true;
    return ['UPDATE project_creation_requests SET status = NULL WHERE id = ?', [second.id]];
  }));
  try {
    await call(betaAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'admins' }, 500);
    assert.ok(cancellationTried);
    assert.equal((await call(betaAdmin, '/api/workspace/settings')).createProjects, 'approval');
    assert.equal((await call(betaAdmin, review)).pendingTotal, 1);
  } finally {
    db.batch = writeBatch;
  }
  await call(betaAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'admins' });
  assert.deepEqual((await call(betaAdmin, review)).items, []);
  assert.equal((await call(betaAdmin, review)).pendingTotal, 0);
  assert.equal((await call(company, requests + '?scope=mine&state=cancelled')).items[0].id, second.id);
  await call(betaAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  const repeat = await call(company, requests, 'POST', { requestId: 'repeat-approval', name: 'OneProject' }, 201);
  const approve = server => call(betaAdmin, requests + '/' + repeat.id + '/approve', 'POST', undefined, 200, server);
  const results = await queueApprovals(workspace.id, [() => approve(app), () => approve(twin)]);
  assert.ok(results.every(item => item.status === 'approved' && item.projectId === results[0].projectId));
  assert.equal(results.filter(item => item.duplicate).length, 1);
  const recorded = await db.all("SELECT target_id FROM audit_log WHERE action = 'project.creation_approve' AND target_id = ?", repeat.id);
  assert.deepEqual(recorded.map(row => row.target_id), [repeat.id]);
  { // 核准的同時，別的連線改了政策或成員
    const policyRace = await call(company, requests, 'POST', { requestId: 'policy-race', name: 'PolicyRace' }, 201);
    const [refused] = await queueApprovals(workspace.id,
      [() => call(betaAdmin, requests + '/' + policyRace.id + '/approve', 'POST', undefined, 409)],
      async locker => {
        await locker.query("UPDATE workspaces SET create_projects = 'admins' WHERE id = $1", [workspace.id]);
        await locker.query("UPDATE project_creation_requests SET status = 'cancelled', decided_reason = '工作區政策已改變' WHERE id = $1", [policyRace.id]);
      });
    assert.equal(refused.error.code, 'RECOVERY_CHANGED');
    assert.equal((await call(betaAdmin, requests + '/' + policyRace.id)).status, 'cancelled');
    assert.equal(await db.get('SELECT id FROM projects WHERE workspace_id = ? AND name = ?', workspace.id, 'PolicyRace'), null);
    assert.equal(await db.get("SELECT 1 FROM audit_log WHERE action = 'project.creation_approve' AND target_id = ?", policyRace.id), null);
    await call(betaAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });

    const applicant = id(company);
    const authorityChanges = [
      ['MemberRemovedRace', "UPDATE workspace_members SET role = 'removed' WHERE workspace_id = $1 AND participant_id = $2",
        [workspace.id, applicant], "UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND participant_id = ?"],
      ['AccountDisabledRace', "UPDATE participants SET status = 'disabled' WHERE id = $1",
        [applicant], "UPDATE participants SET status = 'active' WHERE id = ?"],
    ];
    for (const [name, change, params, reset] of authorityChanges) {
      const race = await call(company, requests, 'POST', { requestId: name, name }, 201);
      try {
        const [refused] = await queueApprovals(workspace.id,
          [() => call(betaAdmin, requests + '/' + race.id + '/approve', 'POST', undefined, 409)],
          locker => locker.query(change, params));
        assert.equal(refused.error.code, 'RECOVERY_CHANGED');
        assert.equal(await db.get('SELECT id FROM projects WHERE workspace_id = ? AND name = ?', workspace.id, name), null);
        assert.equal(await db.get("SELECT 1 FROM audit_log WHERE action = 'project.creation_approve' AND target_id = ?", race.id), null);
      } finally { await db.run(reset, ...params); }
      await call(company, requests + '/' + race.id + '/withdraw', 'POST');
    }
  }

  const member = '/api/participants/' + id(existing);
  await call(homeManager, member + '/disable', 'POST', undefined, 403);
  await call(betaAdmin, member + '/remove', 'POST');
  assert.equal((await call(betaAdmin, member + '/remove', 'POST')).alreadyRemoved, true);
  await call(betaExisting, '/api/me', 'GET', undefined, 404);
  assert.equal((await call(existing, '/api/me')).name, 'Existing');
  const removed = (await call(betaAdmin, '/api/roster')).removed;
  assert.ok(removed.some(person => person.participantId === id(existing)));
  await call(homeManager, member + '/remove', 'POST');
  await call(existing, '/api/me', 'GET', undefined, 404);
  const rejoin = await call(admin, '/api/invites', 'POST', { name: 'Existing' }, 201);
  await call(null, '/api/auth/invite', 'POST', { token: rejoin.token, username: 'existing', password: 'existing-test-password' });
  assert.equal((await call(existing, '/api/me')).name, 'Existing');
  const companyRoute = '/api/participants/' + id(company), adminRoute = '/api/participants/' + id(admin);
  await call(thirdAdmin, companyRoute + '/workspace-role', 'PUT', { role: 'admin' });
  await call(thirdAdmin, adminRoute + '/workspace-role', 'PUT', { role: 'member' });
  await call(admin, companyRoute + '/disable', 'POST', undefined, 409);
  await call(gammaCompany, '/api/auth/reauth', 'POST', { username: 'company', password: 'directory-test' });
  await call(gammaCompany, adminRoute + '/workspace-role', 'PUT', { role: 'admin' });
  await call(admin, companyRoute + '/disable', 'POST');
  await call(company, '/api/me', 'GET', undefined, 401);
  await call(gammaCompany, '/api/me', 'GET', undefined, 401);
  await call(admin, companyRoute + '/enable', 'POST');
  const enabled = await call(null, '/api/auth/directory', 'POST', { username: 'company', password: 'directory-test' });
  const gammaEnabled = { ...enabled, workspace: third.id };
  assert.equal((await call(gammaEnabled, '/api/me')).name, 'CompanyGamma');
  await call(thirdAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  const leaving = await call(gammaEnabled, requests, 'POST', { requestId: 'before-leaving', name: 'LeaveRequest' }, 201);
  const stays = await call({ ...enabled, workspace: workspace.id }, requests, 'POST', { requestId: 'stays-in-beta', name: 'BetaRequest' }, 201);
  await call(gammaEnabled, '/api/auth/reauth', 'POST', { username: 'company', password: 'directory-test' });
  await call(gammaEnabled, '/api/leave', 'POST');
  assert.equal((await call(thirdAdmin, requests + '/' + leaving.id)).status, 'cancelled');
  assert.equal((await call(betaAdmin, requests + '/' + stays.id)).status, 'pending');
  assert.equal((await call({ ...enabled, workspace: workspace.id }, '/api/me')).name, 'CompanyBeta');
  console.log('workspace-admission-test: scoped invitations, directory, TTL, requests, removal and rejoin passed');
} finally {
  live.closeAll();
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
