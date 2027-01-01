import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { memStorage } from '../src/storage-memory.ts';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-workspace-content-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const live = createLiveHub();
const app = createApp({ db, live, storage: dbStorage(db), docStorage: memStorage(), docText: '', config: { rateLimitPerMin: '100000' } });
const origin = 'http://localhost';
const request = (actor, url, method = 'GET', body, raw = false) => app(new Request(origin + encodeURI(url), {
  method, headers: { ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
    ...(actor?.workspace ? { 'X-Aigile-Workspace': actor.workspace } : {}), 'Content-Type': raw ? 'application/octet-stream' : 'application/json' },
  body: raw || body === undefined ? body : JSON.stringify(body),
}), origin);
async function call(actor, url, method = 'GET', body, status = 200, raw = false) {
  const res = await request(actor, url, method, body, raw);
  const obj = await res.json();
  assert.equal(res.status, status, `${method} ${url}: ${JSON.stringify(obj)}`);
  return obj;
}

try {
  const owner = await call(null, '/api/join', 'POST', { name: 'WorkspaceAdmin' }, 201);
  const password = 'workspace-content-pass';
  await call(owner, '/api/me/password', 'PUT', { username: 'workspace-admin', newPassword: password });
  const device = await call(null, '/api/auth/password', 'POST', { username: 'workspace-admin', password });
  await call(device, '/api/auth/reauth', 'POST', { password });
  const teammate = await call(null, '/api/join', 'POST', { name: 'WorkspaceTeammate' }, 201);
  const outsider = await call(null, '/api/join', 'POST', { name: 'WorkspaceOutsider' }, 201);
  const { id: workspace } = await call(device, '/api/workspaces', 'POST', { name: 'Second workspace' }, 201);
  const scoped = { ...owner, workspace }, other = { ...teammate, workspace };
  const teammateId = teammate.participant.participantId;
  await call(scoped, `/api/workspaces/${workspace}/members`, 'POST', { participantId: teammateId });
  const { id: first } = await call(owner, '/api/projects', 'POST', { name: 'First project', visibility: 'open' }, 201);
  const { id: second } = await call(scoped, '/api/projects', 'POST', { name: 'Second project', visibility: 'open' }, 201);
  await call(teammate, `/api/projects/${first}/join`, 'POST', {});
  await call(other, `/api/projects/${second}/join`, 'POST', {});
  const role = { roleKey: 'PG', role: 'PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' };
  const ai = await call(owner, '/api/my-ais', 'POST', { ...role, projects: [first], name: 'DefaultWorkspaceAI' }, 201);
  const scopedAi = await call(scoped, '/api/my-ais', 'POST', { ...role, projects: [second], name: 'SecondaryWorkspaceAI' }, 201);
  await call(ai, '/api/me/state', 'PUT', { currentTask: { title: 'Default workspace task' } });
  await call(scopedAi, '/api/me/state', 'PUT', { currentTask: { title: 'Secondary workspace task' } });

  const otherLive = await request(other, '/api/live');
  const homeLive = await request(teammate, '/api/live');
  assert.equal(otherLive.status, 200);
  assert.equal(homeLive.status, 200);
  const homeReader = homeLive.body.getReader(), otherReader = otherLive.body.getReader();
  const decode = row => new TextDecoder().decode(row.value);
  assert.match(decode(await otherReader.read()), /event: hello/);
  assert.match(decode(await homeReader.read()), /event: hello/);

  const aiId = (await call(scopedAi, '/api/me')).participantId;
  await call({ ...ai, workspace }, '/api/me/state', 'GET', undefined, 404);
  await call({ ...scopedAi, workspace: 'default' }, '/api/me/state', 'GET', undefined, 404);
  const posted = await call(scoped, '/api/messages', 'POST', { project: second, text: '[需確認] Secondary pending decision',
    requestId: 'workspace-content-ask', recipientIds: [teammateId, aiId], replyFrom: [teammateId] }, 201);
  assert.match(decode(await otherReader.read()), new RegExp(posted.messageId));
  assert.equal(await Promise.race([homeReader.read().then(() => 'event'), new Promise(resolve => setTimeout(resolve, 35, 'quiet'))]), 'quiet');
  await homeReader.cancel();
  await otherReader.cancel();

  const feed = await call(other, '/api/notifications');
  const item = feed.items.find(row => row.messageId === posted.messageId);
  assert.ok(item);
  assert.equal((await call(other, '/api/notifications/count')).pending, 1);
  assert.ok(!(await call(teammate, '/api/notifications')).items.some(row => row.messageId === posted.messageId));
  assert.deepEqual((await call(teammate, '/api/notifications/ack', 'POST', { notificationIds: [item.notificationId] })).confirmedIds, []);
  assert.deepEqual((await call(other, '/api/notifications/ack', 'POST', { notificationIds: [item.notificationId] })).confirmedIds, [item.notificationId]);
  const cursor = (await call(scopedAi, '/api/messages')).nextCursor;
  await call(scopedAi, '/api/notifications/ack', 'POST', { cursor });
  assert.equal((await call(scopedAi, '/api/me/state')).state.messagesCursor, cursor);
  assert.equal((await call(ai, '/api/me/state')).state.messagesCursor, undefined);
  assert.equal((await call(other, `/api/participants/${aiId}/state`)).state.currentTask.title, 'Secondary workspace task');
  const reconnect = await request(scopedAi, '/api/me/reconnect');
  assert.equal(reconnect.status, 200);
  const reconnectText = await reconnect.text();
  assert.match(reconnectText, /Secondary workspace task/);
  assert.doesNotMatch(reconnectText, /Default workspace task/);

  assert.ok((await call(other, '/api/team-status')).decisions.some(row => row.messageId === posted.messageId));
  assert.ok(!(await call(teammate, '/api/team-status')).decisions.some(row => row.messageId === posted.messageId));
  await call(teammate, `/api/decisions/${posted.messageId}/resolve`, 'POST', undefined, 404);
  await call(other, `/api/decisions/${posted.messageId}/resolve`, 'POST');
  assert.ok(!(await call(other, '/api/team-status')).decisions.some(row => row.messageId === posted.messageId));

  const { file } = await call(scoped, `/api/files?project=${second}&name=note.txt&post=false`, 'POST', 'Workspace note', 201, true);
  await call(owner, '/api/messages', 'POST', { project: first, text: 'Separate attachment', requestId: 'wrong-workspace-file', fileIds: [file.fileId] }, 404);
  await call(scoped, '/api/messages', 'POST', { project: second, text: 'Workspace attachment', requestId: 'right-workspace-file', fileIds: [file.fileId] }, 201);
  assert.ok((await call(other, '/api/files')).items.some(row => row.fileId === file.fileId));
  assert.ok(!(await call(teammate, '/api/files')).items.some(row => row.fileId === file.fileId));
  assert.equal(await (await request(other, `/api/files/${file.fileId}`)).text(), 'Workspace note');
  await call(teammate, `/api/files/${file.fileId}`, 'GET', undefined, 404);
  assert.ok((await call(scoped, '/api/files/audit')).items.some(row => row.fileId === file.fileId));
  assert.ok(!(await call(owner, '/api/files/audit')).items.some(row => row.fileId === file.fileId));

  const homeDoc = await call(owner, `/api/projects/${first}/docs?name=home.md&kb=1&curate=0`, 'POST',
    '# Scope\nSharedTopic in the home document.', 201, true);
  const emptyScope = await call(other, `/api/projects/${second}/docs`);
  assert.equal(emptyScope.workspaceUsedBytes, 0);
  assert.equal(emptyScope.usedBytes, homeDoc.doc.size);
  const scopedDoc = await call(scoped, `/api/projects/${second}/docs?name=secondary.md&kb=1&curate=0`, 'POST',
    '# Scope\nSharedTopic in the secondary document.', 201, true);
  const { id: privateProject } = await call(scoped, '/api/projects', 'POST', { name: 'Private storage', visibility: 'private' }, 201);
  const privateDoc = await call(scoped, `/api/projects/${privateProject}/docs?name=private.txt`, 'POST', 'Private workspace file.', 201, true);
  await app.flushBackground();
  const homeDocs = await call(teammate, `/api/projects/${first}/docs`);
  const secondDocs = await call(other, `/api/projects/${second}/docs`);
  assert.deepEqual(homeDocs.items.map(doc => doc.docId), [homeDoc.doc.docId]);
  assert.deepEqual(secondDocs.items.map(doc => doc.docId), [scopedDoc.doc.docId]);
  assert.equal(homeDocs.projectBytes, homeDoc.doc.size);
  assert.equal(secondDocs.projectBytes, scopedDoc.doc.size);
  const workspaceTotal = scopedDoc.doc.size + privateDoc.doc.size;
  assert.equal(homeDocs.workspaceUsedBytes, homeDoc.doc.size);
  assert.equal(secondDocs.workspaceUsedBytes, workspaceTotal);
  assert.equal((await call(scoped, `/api/projects/${privateProject}/docs`)).workspaceUsedBytes, workspaceTotal);
  assert.equal(homeDocs.usedBytes, homeDoc.doc.size + workspaceTotal);
  assert.equal(secondDocs.usedBytes, homeDocs.usedBytes);
  assert.equal(secondDocs.limitBytes, emptyScope.limitBytes);
  await call(other, `/api/projects/${privateProject}/docs`, 'GET', undefined, 404);
  const homeSearch = await call(teammate, `/api/projects/${first}/kb/search?q=SharedTopic`);
  const scopedSearch = await call(other, `/api/projects/${second}/kb/search?q=SharedTopic`);
  assert.deepEqual(homeSearch.items.map(result => result.docName), ['home.md']);
  assert.deepEqual(scopedSearch.items.map(result => result.docName), ['secondary.md']);
  await call(teammate, `/api/projects/${first}/docs/${scopedDoc.doc.docId}`, 'GET', undefined, 404);
  await call(other, `/api/projects/${second}/docs/${homeDoc.doc.docId}`, 'GET', undefined, 404);
  const inserted = Promise.withResolvers(), finishUpload = Promise.withResolvers();
  const originalBatch = db.batch;
  const concurrentName = 'concurrent.txt';
  const concurrentText = 'Concurrent workspace file.';
  const finalWorkspaceTotal = scopedDoc.doc.size + Buffer.byteLength(concurrentText);
  let uploading, deleting;
  db.batch = async function (statements, ...rest) {
    const result = await originalBatch.call(this, statements, ...rest);
    if (statements.some(([sql, args]) => /^insert into "?docs"? /i.test(sql.text ?? sql) && args.includes(concurrentName))) {
      inserted.resolve();
      await finishUpload.promise;
    }
    return result;
  };
  try {
    uploading = call(scoped, `/api/projects/${second}/docs?name=${concurrentName}`, 'POST', concurrentText, 201, true);
    await Promise.race([inserted.promise, uploading.then(() => { throw new Error('文件上傳沒有停在資料寫入後'); })]);
    let deleted = false;
    deleting = call(scoped, `/api/projects/${privateProject}/docs/${privateDoc.doc.docId}`, 'DELETE').then(() => { deleted = true; });
    await call(other, `/api/projects/${second}/docs`); // 讀取不用等；刪除要等上傳做完才開始
    assert.equal(deleted, false);
  } finally {
    db.batch = originalBatch;
    finishUpload.resolve();
    await Promise.all([uploading, deleting]);
  }
  const afterUpload = await call(other, `/api/projects/${second}/docs`);
  assert.equal(afterUpload.workspaceUsedBytes, finalWorkspaceTotal);
  assert.equal(afterUpload.usedBytes, homeDoc.doc.size + finalWorkspaceTotal);

  const skill = await call(scoped, `/api/projects/${second}/skills`, 'POST', { files: [{ path: 'SKILL.md',
    text: '---\nname: workspace-example\ndescription: Workspace test fixture\n---\nThis is a test skill.' }] }, 201);
  assert.ok((await call(other, '/api/skills')).items.some(row => row.skillId === skill.skillId));
  assert.ok(!(await call(teammate, '/api/skills')).items.some(row => row.skillId === skill.skillId));
  await call(other, `/api/skills/${skill.skillId}`);
  await call(teammate, `/api/skills/${skill.skillId}`, 'GET', undefined, 404);
  await call(scopedAi, `/api/me/skills/${skill.skillId}/files`);
  await call(scopedAi, '/api/me/skills/installed', 'POST', { skillIds: [skill.skillId] });
  assert.ok((await call(scoped, '/api/skill-sync')).items.some(row => row.aiId === aiId));
  assert.ok(!(await call(owner, '/api/skill-sync')).items.some(row => row.aiId === aiId));
  await call(ai, `/api/me/skills/${skill.skillId}/files`, 'GET', undefined, 404);
  await call({ ...outsider, workspace }, '/api/notifications', 'GET', undefined, 404);
  await call(device, '/api/participants/' + outsider.participant.participantId + '/platform-role', 'PUT', { role: 'admin' });
  await call(outsider, '/api/platform/settings');
  // 平台管理員看得到也進得去每個工作區，但不會因此成為成員
  assert.deepEqual((await call(outsider, '/api/workspaces')).items.find(row => row.id === workspace), { id: workspace, name: (await call(scoped, '/api/workspaces')).items.find(row => row.id === workspace).name, role: 'admin', joined: false });
  assert.ok((await call({ ...outsider, workspace }, '/api/projects')).items.some(row => row.id === second && row.canManage && row.joined === false));
  assert.ok(!(await call(scoped, '/api/roster')).members.some(row => row.participantId === outsider.participant.participantId));
  const secondaryCard = await call(scoped, '/api/cards', 'POST',
    { project: second, requestId: 'workspace-nonmember-card', title: 'Secondary workspace card' }, 201);
  const [homeProjects, secondaryProjects, homeCard, scopedCard, homeBoardSearch, secondaryBoardSearch] = await Promise.all([
    call(teammate, '/api/projects'),
    call(other, '/api/projects'),
    call(teammate, '/api/cards/' + secondaryCard.cardId, 'GET', undefined, 404),
    call(other, '/api/cards/' + secondaryCard.cardId),
    call(teammate, '/api/search?q=Secondary'),
    call(other, '/api/search?q=Secondary'),
  ]);
  assert.ok(homeProjects.items.some(row => row.id === first));
  assert.ok(!homeProjects.items.some(row => row.id === second));
  assert.ok(secondaryProjects.items.some(row => row.id === second));
  assert.ok(!secondaryProjects.items.some(row => row.id === first));
  assert.equal(homeCard.error.code, 'NOT_FOUND');
  assert.equal(scopedCard.title, 'Secondary workspace card');
  assert.ok(!homeBoardSearch.cards.some(row => row.cardId === secondaryCard.cardId));
  assert.ok(!homeBoardSearch.messages.some(row => row.messageId === posted.messageId));
  assert.ok(secondaryBoardSearch.cards.some(row => row.cardId === secondaryCard.cardId));
  assert.ok(secondaryBoardSearch.messages.some(row => row.messageId === posted.messageId));
  const deniedReads = ['/api/messages/' + posted.messageId, '/api/cards/' + secondaryCard.cardId,
    '/api/projects/' + second + '/docs', '/api/audit-log?project=' + second];
  for (const url of deniedReads) {
    assert.equal((await call(outsider, url, 'GET', undefined, 404)).error.code, 'NOT_FOUND');
    await call({ ...outsider, workspace }, url); // 平台管理員切到該工作區就能讀
  }
  await call({ ...outsider, workspace }, '/api/team-status');
  await call(device, '/api/participants/' + outsider.participant.participantId + '/platform-role', 'PUT', { role: 'none' });
  for (const url of [...deniedReads, '/api/team-status']) await call({ ...outsider, workspace }, url, 'GET', undefined, 404); // 收回後立刻失效
  const homeEvents = '/api/projects/' + first + '/events';
  const secondaryEvents = '/api/projects/' + second + '/events';
  await call(owner, '/api/messages', 'POST', { project: first, text: 'Home workspace event', requestId: 'workspace-home-event' }, 201);
  assert.ok((await call(other, secondaryEvents)).items.length > 0);
  await call(scoped, '/api/participants/' + teammateId + '/remove', 'POST');
  await call(other, secondaryEvents, 'GET', undefined, 404);
  await call(teammate, secondaryEvents, 'GET', undefined, 404);
  assert.ok((await call(teammate, homeEvents)).items.length > 0);
  console.log('workspace-content-test: notifications, attachments, documents, knowledge search, live, memory, decisions and skills are scoped');
} finally {
  live.closeAll();
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
