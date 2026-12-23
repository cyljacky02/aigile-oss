import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { defaultColumns } from '../src/project-board.js';
import { openTestDb, TEST_PG_URL } from './test-db.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-governance-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
const identity = { id: '09248830-93e1-4ee5-ad77-2828bd00351b', displayName: '公司成員', enabled: true };
const directory = { scope: 'test-directory', allowInsecureHttp: true,
  async verify({ login, password }) { return identity.enabled && login === 'tester' && password === 'directory-fixture' ? identity : null; },
  async lookupById(id) { return id === identity.id ? identity : null; },
};
const storage = dbStorage(db);
const app = createApp({ db, storage, docStorage: storage, docText: '', config: { directory, rateLimitPerMin: '100000' } });
async function call(actor, url, method = 'GET', body, status = 200) {
  const response = await app(new Request('http://localhost' + encodeURI(url), {
    method, headers: { 'Content-Type': 'application/json', ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
      ...(actor?.workspace ? { 'X-Aigile-Workspace': actor.workspace } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), 'http://localhost');
  const out = await response.json();
  assert.ok([status].flat().includes(response.status), `${method} ${url}: ${response.status} ${JSON.stringify(out)}`);
  return out;
}

async function competeWithBoardWrite(projectId, prepare, send, matches) {
  const { default: pg } = await import('pg');
  const { assertTestPgUrl, testSchemaFor } = await import('../src/db-pg.js');
  const writer = new pg.Client({ connectionString: assertTestPgUrl(TEST_PG_URL) });
  const runBatch = db.batch;
  const waiting = Promise.withResolvers();
  let competing;
  await writer.connect();
  try {
    await writer.query(`SET search_path TO ${testSchemaFor(temp)}`);
    await writer.query('BEGIN');
    await writer.query('UPDATE projects SET board_revision = board_revision WHERE id = $1', [projectId]);
    await prepare(writer);
    db.batch = function (statements) {
      if (matches(statements)) waiting.resolve();
      return runBatch.call(this, statements);
    };
    competing = send();
    await Promise.race([waiting.promise, competing.then(() => { throw new Error('請求在抵達看板寫入前就結束'); })]);
    await writer.query('COMMIT');
    return await competing;
  } finally {
    db.batch = runBatch;
    await writer.end();
    await competing?.catch(() => {});
  }
}

try {
  const owner = await call(null, '/api/join', 'POST', { name: '首位管理員' }, 201);
  const viewer = await call(null, '/api/join', 'POST', { name: '檢視成員' }, 201);
  const manager = await call(null, '/api/join', 'POST', { name: '新增管理員' }, 201);
  const ordinary = await call(null, '/api/join', 'POST', { name: '一般成員' }, 201);
  const [ownerId, viewerId, managerId] = [owner, viewer, manager].map(person => person.participant.participantId);
  const workspaceRole = id => `/api/participants/${id}/workspace-role`;
  const platformRole = id => `/api/participants/${id}/platform-role`;
  assert.equal((await call(owner, workspaceRole(managerId), 'PUT', { role: 'admin' }, 403)).error.code, 'PASSWORD_REQUIRED');
  const password = 'local-test-password';
  await call(owner, '/api/me/password', 'PUT', { username: 'test-admin', newPassword: password, newPasswordAgain: password });
  assert.equal((await call(owner, workspaceRole(managerId), 'PUT', { role: 'admin' }, 403)).error.code, 'DEVICE_REQUIRED');
  const device = await call(null, '/api/auth/password', 'POST', { username: 'test-admin', password });
  const otherDevice = await call(null, '/api/auth/password', 'POST', { username: 'test-admin', password });
  assert.equal((await call(device, workspaceRole(managerId), 'PUT', { role: 'admin' }, 403)).error.code, 'REAUTH_REQUIRED');
  await call(device, '/api/auth/reauth', 'POST', { password });
  await call(device, workspaceRole(ownerId), 'PUT', { role: 'member' }, 409);
  await call(device, platformRole(ownerId), 'PUT', { role: 'none' }, 409);
  await call(device, workspaceRole(managerId), 'PUT', { role: 'admin' });
  await call(device, workspaceRole(managerId), 'PUT', { role: 'admin' });
  await call(manager, platformRole(managerId), 'PUT', { role: 'admin' }, 403);
  assert.equal((await call(owner, '/api/roster')).members.find(person => person.participantId === managerId).workspaceRole, 'admin');
  assert.equal((await call(viewer, '/api/roster')).accounts, undefined);
  const workspaceRoleAudit = '/api/audit-log?action=workspace.admin_role';
  const { items: grants } = await call(device, workspaceRoleAudit);
  assert.deepEqual(grants.map(({ actorId, targetId, detail }) => ({ actorId, targetId, detail })), [
    { actorId: ownerId, targetId: managerId, detail: { role: 'admin' } },
  ]);
  assert.ok(!Number.isNaN(Date.parse(grants[0].at)));
  await call(device, workspaceRole(managerId), 'PUT', { role: 'member' });
  const { items: roleChanges } = await call(device, workspaceRoleAudit);
  assert.deepEqual(roleChanges.map(({ actorId, targetId, detail }) => ({ actorId, targetId, detail })), [
    { actorId: ownerId, targetId: managerId, detail: { role: 'member' } },
    { actorId: ownerId, targetId: managerId, detail: { role: 'admin' } },
  ]);
  await call(device, workspaceRole(managerId), 'PUT', { role: 'admin' });

  const templatePath = '/api/workspace/project-templates';
  const defaults = { name: '私有範本', visibility: 'private', statuses: defaultColumns };
  const template = await call(owner, templatePath, 'POST', defaults, 201);
  await call(viewer, templatePath, 'POST', defaults, 403);
  const { id: project } = await call(owner, '/api/projects', 'POST', { name: '私有工作', visibility: template.visibility, statuses: template.statuses }, 201);
  const projectPath = `/api/projects/${project}`;
  assert.ok(!(await call(viewer, '/api/joinable-projects')).items.some(item => item.id === project));
  await call(ordinary, projectPath + '/members', 'GET', undefined, 404);
  // 工作區管理員有權限，但不會因此成為成員
  const seen = await call(manager, projectPath + '/members');
  assert.equal(seen.canManage, true);
  assert.ok(!seen.members.some(person => person.participantId === managerId));
  assert.ok(!(await call(ordinary, '/api/roster')).members.flatMap(person => person.memberships).some(member => member.project === project));
  await call(owner, projectPath + '/members', 'POST', { participantIds: [viewerId], role: 'viewer' }, 201);
  const members = (await call(viewer, projectPath + '/members')).members;
  assert.equal(members.find(person => person.participantId === viewerId).role, 'viewer');
  await call(viewer, projectPath + '/visibility', 'PUT', { visibility: 'open' }, 403);
  await call(viewer, '/api/cards', 'POST', { project, requestId: 'viewer-write', title: '不可編輯' }, 403);

  const boardPath = projectPath + '/statuses';
  const board = await call(owner, boardPath, 'POST', { name: '待排程', category: '待處理', color: 'violet' }, 201);
  assert.deepEqual(board.required, ['待處理', '進行中', '已完成']);
  const column = board.items.find(item => item.name === '待排程');
  const defaultTodo = board.items.find(item => item.name === '待處理');
  const doing = board.items.find(item => item.category === '進行中');
  assert.equal((await call(viewer, boardPath)).canManage, false);
  await call(viewer, boardPath, 'POST', { name: '唯讀不可新增', category: '待處理' }, 403);
  await call(owner, boardPath, 'POST', { name: '進行中', category: '待處理' }, 400);
  await call(owner, boardPath, 'POST', { name: '待排程', category: '待處理' }, 400);
  await call(owner, boardPath + '/order', 'PUT', { ids: board.items.map(() => column.id) }, 400);
  assert.equal((await call(owner, boardPath + '/' + doing.id, 'DELETE', {}, 409)).error.code, 'LAST_REQUIRED');
  const order = [column.id, ...board.items.filter(item => item.id !== column.id).map(item => item.id)];
  assert.deepEqual((await call(owner, boardPath + '/order', 'PUT', { ids: order })).items.map(item => item.id), order);
  const card = await call(owner, '/api/cards', 'POST', { project, requestId: 'work-card', title: '看板工作', status: '待處理' }, 201);
  const cardPath = `/api/cards/${card.cardId}`;
  const moved = await call(owner, cardPath + '/board-status', 'PUT', { statusId: column.id });
  assert.equal(moved.status, '待處理');
  assert.equal((await call(owner, cardPath)).statusName, '待排程');
  assert.equal((await call(owner, '/api/cards?project=mine')).items.find(item => item.cardId === card.cardId).statusId, column.id);
  assert.equal((await call(owner, boardPath + '/' + column.id, 'PATCH', { category: '進行中' }, 409)).error.code, 'STATUS_NOT_EMPTY');
  assert.equal((await call(owner, boardPath + '/' + column.id, 'PATCH', { name: '準備排程' })).items.find(item => item.id === column.id).category, '待處理');
  assert.equal((await call(owner, cardPath)).statusName, '準備排程');
  await call(owner, boardPath + '/' + column.id, 'DELETE', {}, 409);
  await call(owner, boardPath + '/' + column.id, 'DELETE', { moveTo: defaultTodo.id });
  assert.equal((await call(owner, cardPath)).statusId, defaultTodo.id);
  const beforeRace = await call(owner, boardPath, 'POST', { name: '輪候佇列', category: '待處理' }, 201);
  const raceColumn = beforeRace.items.find(item => item.name === '輪候佇列');
  const [movedDuringDelete, afterRace] = await Promise.all([
    call(owner, cardPath + '/board-status', 'PUT', { statusId: raceColumn.id }, [200, 400, 409]),
    call(owner, boardPath + '/' + raceColumn.id, 'DELETE', { moveTo: defaultTodo.id }),
  ]);
  if (!movedDuringDelete.error) assert.equal(movedDuringDelete.status, '待處理');
  assert.ok(!afterRace.items.some(item => item.id === raceColumn.id));
  const settled = await call(owner, cardPath);
  assert.deepEqual([settled.status, settled.statusId], ['待處理', defaultTodo.id]);
  { // 別的連線同時在改同一個專案的看板
    const { items } = await call(owner, boardPath, 'POST', { name: '跨連線欄位', category: '待處理' }, 201);
    const candidate = items.find(item => item.name === '跨連線欄位');
    const { seq } = await db.get('SELECT seq FROM cards WHERE project = ? AND request_id = ?', project, 'work-card');
    const blockedDelete = await competeWithBoardWrite(project,
      writer => writer.query('UPDATE cards SET status_id = $1 WHERE seq = $2', [candidate.id, seq]),
      () => call(owner, boardPath + '/' + candidate.id, 'DELETE', {}, 409),
      statements => statements.some(([sql]) => sql.startsWith('DELETE FROM project_statuses')));
    assert.equal(blockedDelete.error.code, 'CONFLICT');
    assert.equal((await call(owner, cardPath)).statusId, candidate.id);
    await call(owner, cardPath + '/board-status', 'PUT', { statusId: defaultTodo.id });
    const blockedMove = await competeWithBoardWrite(project,
      writer => writer.query('DELETE FROM project_statuses WHERE project = $1 AND id = $2', [project, candidate.id]),
      () => call(owner, cardPath + '/board-status', 'PUT', { statusId: candidate.id }, 409),
      statements => statements.some(([sql]) => sql.startsWith('UPDATE cards SET status_id =')));
    assert.equal(blockedMove.error.code, 'CONFLICT');
    assert.equal((await call(owner, cardPath)).statusId, defaultTodo.id);
  }

  await call(owner, projectPath + '/visibility', 'PUT', { visibility: 'open' });
  assert.equal((await call(manager, '/api/joinable-projects')).items.find(item => item.id === project).visibility, 'open');
  await call(manager, projectPath + '/join', 'POST', {});
  assert.equal((await call(manager, projectPath + '/members')).members.find(person => person.participantId === managerId).role, 'member');

  await call(owner, templatePath + '/' + template.id, 'PUT', { ...defaults, name: '換名稱', expected: defaults });
  await call(owner, templatePath + '/' + template.id, 'DELETE', { expected: defaults }, 409);
  await call(owner, templatePath + '/' + template.id, 'DELETE', { expected: { ...defaults, name: '換名稱' } });
  assert.deepEqual((await call(manager, templatePath)).items, []);

  const reauthPolicy = { recoveryDays: 30, deleteOwnMessages: 'members' };
  assert.equal((await call(viewer, '/api/workspace/delete-policy', 'PUT', reauthPolicy, 403)).error.code, 'READ_ONLY');
  assert.equal((await call(ordinary, '/api/workspace/delete-policy', 'PUT', reauthPolicy, 403)).error.code, 'NOT_ADMIN');
  assert.equal((await call(owner, '/api/auth/reauth', 'POST', { password }, 403)).error.code, 'DEVICE_REQUIRED');
  assert.equal((await call(device, '/api/auth/reauth', 'POST', { password: 'incorrect-fixture-password' }, 400)).error.code, 'WRONG_PASSWORD');
  await db.run('UPDATE devices SET reauth_at = ? WHERE participant_id = ? AND reauth_at > 0', Date.now() - 11 * 60_000, ownerId);
  assert.equal((await call(device, '/api/workspace/delete-policy', 'PUT', { recoveryDays: 30, deleteOwnMessages: 'members' }, 403)).error.code, 'REAUTH_REQUIRED');
  await call(device, '/api/auth/reauth', 'POST', { password });
  await call(otherDevice, '/api/workspace/delete-policy', 'PUT', { recoveryDays: 30, deleteOwnMessages: 'members' }, 403);
  assert.equal((await call(device, '/api/platform/settings')).recoveryDays, 30);
  assert.equal((await call(otherDevice, '/api/platform/settings', 'PUT', { recoveryDays: 12 }, 403)).error.code, 'REAUTH_REQUIRED');
  assert.equal((await call(device, '/api/platform/settings', 'PUT', { recoveryDays: 12 })).recoveryDays, 12);
  assert.equal((await call(device, '/api/workspace/delete-policy')).recoveryDays, 12);
  await call(device, '/api/workspace/delete-policy', 'PUT', { recoveryDays: 30, deleteOwnMessages: 'members' });
  const { messageId } = await call(device, '/api/messages', 'POST', { project, text: '[通知] 復原時應保留原文', requestId: 'recovery-msg' }, 201);
  const messagePath = `/api/messages/${messageId}`;
  assert.equal((await call(device, messagePath, 'DELETE')).message.text, '');
  assert.ok((await call(manager, messagePath)).deletedAt);
  assert.ok(!(await call(manager, '/api/search/messages?q=原文')).items.some(message => message.messageId === messageId));
  assert.equal((await call(device, messagePath + '/restore', 'POST', {})).message.text, '[通知] 復原時應保留原文');
  const clear = projectPath + '/messages/clear';
  await call(otherDevice, clear, 'POST', { confirmName: '私有工作' }, 403);
  const batch = await call(device, clear, 'POST', { confirmName: '私有工作' });
  assert.ok(batch.messages >= 1);
  assert.ok((await call(manager, '/api/me/notices')).items.some(notice =>
    notice.kind === 'project_messages_cleared' && notice.detail === '私有工作'));
  assert.equal((await call(device, '/api/message-clears')).items[0].clearId, batch.clearId);
  assert.equal((await call(device, `/api/message-clears/${batch.clearId}/restore`, 'POST', {})).restored, batch.messages);

  await call(device, '/api/workspace/delete-policy', 'PUT', { recoveryDays: 0 });
  const parent = await call(device, '/api/messages', 'POST',
    { project, text: '[通知] 立即清除原文', requestId: 'purge-immediate' }, 201);
  const reply = await call(device, '/api/messages', 'POST',
    { project, text: '[回覆] 父訊息清除後仍可讀', replyToMessageId: parent.messageId, requestId: 'purge-reply' }, 201);
  const parentPath = '/api/messages/' + parent.messageId;
  const removedMessage = (await call(device, parentPath, 'DELETE')).message;
  assert.ok(removedMessage.purgedAt);
  assert.equal(removedMessage.text, '');
  assert.equal((await db.get('SELECT text FROM messages WHERE id = ?', parent.messageId)).text, '');
  assert.equal((await call(device, '/api/messages/' + reply.messageId)).replyToMessageId, parent.messageId);
  await call(device, parentPath + '/restore', 'POST', {}, 409);
  const inherited = await call(device, '/api/workspace/delete-policy', 'PUT', { recoveryDays: null });
  assert.equal(inherited.workspaceRecoveryDays, null);
  assert.equal(inherited.recoveryDays, 12);
  const delayed = await call(device, '/api/messages', 'POST',
    { project, text: '[通知] 排程清除原文', requestId: 'purge-scheduled' }, 201);
  await call(device, '/api/messages/' + delayed.messageId, 'DELETE');
  assert.equal((await db.get('SELECT text FROM messages WHERE id = ?', delayed.messageId)).text, '[通知] 排程清除原文');
  await db.run("UPDATE messages SET purge_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", delayed.messageId);
  assert.equal((await app.runScheduled()).messagesPurged, 1);
  assert.equal((await app.runScheduled()).messagesPurged, 0);
  assert.equal((await db.get('SELECT text FROM messages WHERE id = ?', delayed.messageId)).text, '');

  const { id: toDelete } = await call(device, '/api/projects', 'POST', { name: '獨立復原測試' }, 201);
  const projectRecovery = `/api/projects/${toDelete}`;
  await call(device, projectRecovery + '/archive', 'POST');
  await call(otherDevice, projectRecovery + '/delete', 'POST', { confirmName: '獨立復原測試' }, 403);
  await call(device, projectRecovery + '/delete', 'POST', { confirmName: '獨立復原測試' });
  assert.ok(!(await call(device, '/api/projects')).items.some(item => item.id === toDelete));
  assert.ok((await call(device, '/api/projects/deleted')).items.some(item => item.id === toDelete));
  await call(device, projectRecovery + '/restore', 'POST');
  assert.equal((await call(device, '/api/projects')).items.find(item => item.id === toDelete).archived, true);
  const audits = (await call(device, '/api/audit-log')).items;
  assert.ok(audits.some(item => item.action === 'project.restore' && item.targetId === toDelete));
  assert.ok(audits.some(item => item.action === 'message.restore' && item.targetId === messageId));
  assert.ok(!JSON.stringify(audits).includes('復原時應保留原文'));
  await call(viewer, '/api/audit-log', 'GET', undefined, 403);
  await call(device, '/api/audit-log?from=invalid-date', 'GET', undefined, 400);
  const query = '/api/audit-log?action=message.restore&actorId=' + ownerId + '&project=' + project;
  assert.deepEqual((await call(device, query)).items.map(item => item.targetId), [messageId]);
  assert.deepEqual((await call(device, query + '&until=2000-01-01')).items, []);
  assert.deepEqual((await call(device, query + '&from=2000-01-01')).items.map(item => item.targetId), [messageId]);
  const latestAudit = await call(device, '/api/audit-log?limit=1');
  assert.equal(latestAudit.nextBefore, latestAudit.items[0].id);
  const nextAudit = await call(device, '/api/audit-log?limit=1&before=' + latestAudit.nextBefore);
  assert.ok(nextAudit.items[0].id < latestAudit.items[0].id);
  const workspace = await call(device, '/api/workspaces', 'POST', { name: '分區驗收' }, 201);
  const scopedAdmin = { ...device, workspace: workspace.id }, scopedMember = { ...viewer, workspace: workspace.id };
  await call(scopedMember, '/api/projects', 'GET', undefined, 404);
  await call(scopedAdmin, `/api/workspaces/${workspace.id}/members`, 'POST', { participantId: viewerId });
  await call(scopedAdmin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  await call(scopedMember, '/api/projects', 'POST', { name: '不經申請建案' }, 403);
  const requestPath = '/api/project-creation-requests';
  const specification = { requestId: 'workspace-proposal', name: '審核建案', visibility: 'review', reason: '使用工作區資格' };
  const proposal = await call(scopedMember, requestPath, 'POST', specification, 201);
  assert.equal((await call(scopedMember, requestPath, 'POST', specification)).id, proposal.id);
  await call(device, requestPath + '/' + proposal.id, 'GET', undefined, 404);
  const granted = await call(scopedAdmin, `${requestPath}/${proposal.id}/approve`, 'POST');
  assert.equal(granted.status, 'approved');
  const repeated = await call(scopedAdmin, `${requestPath}/${proposal.id}/approve`, 'POST');
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.projectId, granted.projectId);
  const workspaceCard = await call(scopedMember, '/api/cards', 'POST',
    { project: granted.projectId, title: '工作區的卡', requestId: 'secondary-card' }, 201);
  await call(viewer, '/api/cards/' + workspaceCard.cardId, 'GET', undefined, 404);
  assert.equal((await call(scopedMember, '/api/cards/' + workspaceCard.cardId)).project, granted.projectId);
  assert.ok(!(await call(scopedMember, '/api/projects')).items.some(item => item.id === project));

  const { id: scopedRecovery } = await call(scopedAdmin, '/api/projects', 'POST', { name: '次工作區復原' }, 201);
  const scopedPath = `/api/projects/${scopedRecovery}`;
  const scopedText = '[通知] 次工作區復原原文';
  const scopedMessage = await call(scopedAdmin, '/api/messages', 'POST', { project: scopedRecovery, text: scopedText, requestId: 'scoped-recovery' }, 201);
  const testDoc = 'fixture-purge-doc';
  const testAt = new Date().toISOString();
  await storage.put('docs/' + testDoc, new TextEncoder().encode('synthetic project data'));
  await db.run(`INSERT INTO docs (id, project, name, ext, mime, size, sha256, uploader_id, created_at, updated_at)
    VALUES (?, ?, 'fixture.txt', 'txt', 'text/plain', 22, 'test-hash', ?, ?, ?)`, testDoc, scopedRecovery, ownerId, testAt, testAt);
  const batchWrite = db.batch;
  let authorityRechecked = false;
  db.batch = async statements => {
    if (statements.some(([, args]) => args.includes('message.clear'))) {
      authorityRechecked = true; // 平台與工作區管理權都在寫入前被收回
      await db.run("UPDATE participants SET platform_role = 'none' WHERE id = ?", ownerId);
      await db.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND participant_id = ?", workspace.id, ownerId);
    }
    return batchWrite.call(db, statements);
  };
  try {
    const denied = await call(scopedAdmin, scopedPath + '/messages/clear', 'POST', { confirmName: '次工作區復原' }, 403);
    assert.equal(denied.error.code, 'NOT_ADMIN');
    assert.ok(authorityRechecked);
    assert.equal((await db.get('SELECT deleted_at FROM messages WHERE id = ?', scopedMessage.messageId)).deleted_at, null);
    assert.equal(await db.get("SELECT 1 FROM audit_log WHERE project = ? AND action = 'message.clear'", scopedRecovery), null);
  } finally {
    db.batch = batchWrite;
    await db.run("UPDATE participants SET platform_role = 'admin' WHERE id = ?", ownerId);
    await db.run("UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND participant_id = ?", workspace.id, ownerId);
  }
  const cleared = await call(scopedAdmin, scopedPath + '/messages/clear', 'POST', { confirmName: '次工作區復原' });
  const restoreClear = `/api/message-clears/${cleared.clearId}/restore`;
  assert.ok((await call(scopedAdmin, '/api/message-clears')).items.some(row => row.clearId === cleared.clearId));
  assert.ok(!(await call(device, '/api/message-clears')).items.some(row => row.clearId === cleared.clearId));
  await call(device, restoreClear, 'POST', {}, 404);
  await call(scopedAdmin, restoreClear, 'POST', {});
  assert.equal((await call(scopedAdmin, `/api/messages/${scopedMessage.messageId}`)).text, scopedText);
  assert.ok((await call(scopedAdmin, '/api/audit-log')).items.some(row => row.project === scopedRecovery));
  assert.ok(!(await call(device, '/api/audit-log')).items.some(row => row.project === scopedRecovery));

  await call(scopedAdmin, scopedPath + '/archive', 'POST');
  await call(scopedAdmin, scopedPath + '/delete', 'POST', { confirmName: '次工作區復原' });
  assert.ok((await call(scopedAdmin, '/api/projects/deleted')).items.some(row => row.projectId === scopedRecovery));
  assert.ok(!(await call(device, '/api/projects/deleted')).items.some(row => row.projectId === scopedRecovery));
  await call(device, scopedPath + '/restore', 'POST', undefined, 404);
  await call(scopedAdmin, scopedPath + '/purge-preview', 'GET', undefined, 409);
  await db.run("UPDATE projects SET purge_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", scopedRecovery);
  assert.ok(!(await call(scopedAdmin, '/api/projects/deleted')).items.some(row => row.projectId === scopedRecovery));
  assert.equal((await call(scopedAdmin, '/api/projects/deleted?expired=1')).items.find(row => row.projectId === scopedRecovery).canRestore, false);
  await call(device, scopedPath + '/purge-preview', 'GET', undefined, 404);
  await call(scopedMember, scopedPath + '/purge-preview', 'GET', undefined, 403);
  const preview = await call(scopedAdmin, scopedPath + '/purge-preview');
  assert.equal(preview.counts.messages, 1);
  assert.equal(preview.retentionMode, 'scheduled');
  assert.ok(preview.evidence.auditEvents >= 3);
  assert.equal((await db.get('SELECT text FROM messages WHERE id = ?', scopedMessage.messageId)).text, scopedText);
  assert.equal((await app.runScheduled()).projectsPurged, 1);
  assert.equal((await storage.get('docs/' + testDoc)), null);
  assert.equal(await db.get('SELECT id FROM docs WHERE id = ?', testDoc), null);
  assert.equal((await db.get('SELECT text FROM messages WHERE id = ?', scopedMessage.messageId)).text, '');
  assert.equal((await app.runScheduled()).projectsPurged, 0);
  assert.deepEqual((await call(scopedAdmin, '/api/audit-log?action=project.purge&project=' + scopedRecovery))
    .items.map(item => item.targetId), [scopedRecovery]);
  await call(device, '/api/audit-log?project=' + scopedRecovery, 'GET', undefined, 404);
  await call(scopedAdmin, scopedPath + '/purge-preview', 'GET', undefined, 410);

  await call(null, '/api/auth/directory', 'POST', { username: 'tester', password: 'directory-fixture' }, 403);
  // Reauthentication requires a writable account; the viewer above is intentionally read-only.
  const directoryMemberId = ordinary.participant.participantId;
  await call(device, `/api/participants/${directoryMemberId}/projects`, 'PUT', { projects: ['\u9810\u8a2d\u5c08\u6848'] });
  await call(device, `/api/participants/${directoryMemberId}/directory-identity`, 'PUT', { directoryId: identity.id });
  const companyDevice = await call(null, '/api/auth/directory', 'POST', { username: 'tester', password: 'directory-fixture' });
  assert.equal((await call(companyDevice, '/api/me')).loginProvider, 'directory');
  await call(companyDevice, '/api/auth/reauth', 'POST', { username: 'tester', password: 'directory-fixture' });
  identity.enabled = false;
  await app.refreshDirectory();
  await call(companyDevice, '/api/me', 'GET', undefined, 401);
  console.log('project-governance-test: board, recovery, workspace requests and directory sessions passed');
} finally {
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
