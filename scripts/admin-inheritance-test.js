// 上層管理員包含下層權限：平台管理員 ⊇ 工作區管理員 ⊇ 專案管理員，含私人專案。
// 同時驗證邊界：一般成員看不到、AI 不繼承、有權限不等於已參與、私訊不開放、收回後立刻失效。
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { testToken } from './test-token.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-inherit-'));
const db = await openTestDb(path.join(temp, 'switch.db'));
const live = createLiveHub();
const app = createApp({ db, live, storage: dbStorage(db), config: { rateLimitPerMin: '1000000' } });
const site = 'http://localhost', password = 'inherit-fixture-password';
async function call(actor, route, method = 'GET', body, status = 200) {
  const res = await app(new Request(site + route, { method, headers: { 'Content-Type': 'application/json',
    ...(actor ? { Authorization: 'Bearer ' + actor.token } : {}), ...(actor?.workspace ? { 'X-Aigile-Workspace': actor.workspace } : {}), ...(actor?.also ? { 'X-Aigile-Also': actor.also } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body) }), site);
  const value = await res.json();
  assert.equal(res.status, status, `${method} ${route} ${JSON.stringify(value).slice(0, 400)}`);
  return value;
}
let n = 0;
async function human(name) {
  const joined = await call(null, '/api/join', 'POST', { name }, 201), username = name.toLowerCase() + '.user';
  await call(joined, '/api/me/password', 'PUT', { username, newPassword: password });
  const { token } = await call(null, '/api/auth/password', 'POST', { username, password });
  await call({ token }, '/api/auth/reauth', 'POST', { password });
  return { token, id: joined.participant.participantId };
}
async function aiOf(owner, name, projects, status = 201) {
  const made = await call(owner, '/api/my-ais', 'POST', { projects, roleKey: 'PG', role: 'PG', name, duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }, status);
  return status === 201 ? { id: made.participantId, token: await testToken(db, made.participantId), workspace: owner.workspace } : made;
}
const at = (actor, workspace) => ({ ...actor, workspace });

try {
  const platform = await human('Platform'), betaAdmin = await human('BetaAdmin'), lead = await human('Lead'), member = await human('Member'), homeAdmin = await human('HomeAdmin');
  await call(platform, `/api/participants/${homeAdmin.id}/workspace-role`, 'PUT', { role: 'admin' });
  const { id: ws } = await call(platform, '/api/workspaces', 'POST', { name: 'Beta' }, 201);
  for (const p of [betaAdmin, lead, member]) await call(at(platform, ws), `/api/workspaces/${ws}/members`, 'POST', { participantId: p.id });
  assert.ok((await call(at(platform, ws), '/api/audit-log?action=workspace.member_add')).items.length >= 3, '加入工作區要有稽核');
  await call(at(platform, ws), `/api/participants/${betaAdmin.id}/workspace-role`, 'PUT', { role: 'admin' });
  // 平台管理員離開 Beta：之後的權限只來自平台身分
  await call(at(betaAdmin, ws), `/api/participants/${platform.id}/workspace-role`, 'PUT', { role: 'member' });
  await db.run('DELETE FROM workspace_members WHERE workspace_id = ? AND participant_id = ?', ws, platform.id);
  await call(at(betaAdmin, ws), '/api/workspace/settings', 'PUT', { createProjects: 'members' });
  const [root, wsAdmin, owner, plain] = [platform, betaAdmin, lead, member].map(p => at(p, ws));
  const secret = (await call(owner, '/api/projects', 'POST', { name: 'Secret', visibility: 'private' }, 201)).id;
  const base = `/api/projects/${secret}`;
  const first = await call(owner, '/api/messages', 'POST', { project: secret, text: 'confidential plan', requestId: 'm' + n++, recipientIds: [] }, 201);
  const card = (await call(owner, '/api/cards', 'POST', { project: secret, title: 'Secret card', requestId: 'c' + n++ }, 201)).cardId;

  // 一般成員與別區管理員：看不到、不能加入、不能申請
  for (const [who, status] of [[plain, 404], [homeAdmin, 404], [at(homeAdmin, ws), 404]]) {
    await call(who, base + '/members', 'GET', undefined, status);
    await call(who, '/api/messages?project=' + secret, 'GET', undefined, status);
    await call(who, '/api/cards/' + card, 'GET', undefined, status);
  }
  await call(plain, base + '/join', 'POST', {}, 404);
  await call(plain, base + '/join-requests', 'POST', {}, 404);

  // 兩種上層管理員都沒有加入這個私人專案，但能看、能寫、能管
  assert.deepEqual((await call(platform, '/api/workspaces')).items.find(w => w.id === ws), { id: ws, name: 'Beta', role: 'admin', joined: false });
  for (const admin of [root, wsAdmin]) {
    const tag = admin === root ? 'platform' : 'workspace';
    const listed = (await call(admin, '/api/projects')).items.find(p => p.id === secret);
    assert.deepEqual([listed.canManage, listed.joined], [true, false], tag);
    assert.ok((await call(admin, '/api/messages?project=' + secret)).items.some(m => m.text === 'confidential plan'), tag);
    assert.equal((await call(admin, '/api/messages/' + first.messageId)).text, 'confidential plan');
    assert.ok((await call(admin, '/api/cards?project=' + secret)).items.some(c => c.cardId === card), tag);
    await call(admin, '/api/cards/' + card);
    await call(admin, base + '/docs');
    await call(admin, '/api/messages', 'POST', { project: secret, text: tag + ' note', requestId: 'm' + n++, recipientIds: [] }, 201);
    await call(admin, '/api/cards', 'POST', { project: secret, title: tag + ' card', requestId: 'c' + n++ }, 201);
    await call(admin, base, 'PATCH', { name: 'Secret-' + tag });
    await call(admin, base + '/members', 'POST', { participantIds: [member.id], role: 'member' }, 201);
    await call(plain, base + '/members');
    await call(admin, `${base}/members/${member.id}`, 'PUT', { role: 'admin' });
    await call(admin, `${base}/members/${member.id}`, 'DELETE', {});
    await call(plain, base + '/members', 'GET', undefined, 404);
    await call(admin, base + '/visibility', 'PUT', { visibility: 'private' });
    const spare = `/api/projects/${(await call(owner, '/api/projects', 'POST', { name: 'Spare-' + tag, visibility: 'private' }, 201)).id}`;
    await call(admin, spare + '/archive', 'POST');
    assert.ok((await call(admin, '/api/projects')).items.some(p => spare.endsWith(p.id) && p.archived), '封存後仍看得到，才能還原');
    await call(admin, spare + '/unarchive', 'POST');
    await call(admin, spare + '/archive', 'POST');
    await call(admin, spare + '/delete', 'POST', { confirmName: 'Spare-' + tag });
    await call(admin, '/api/invites', 'POST', { name: 'New' + tag, projects: [{ project: secret, role: 'member', title: '' }] }, 201);
    await call(admin, '/api/workspace/settings', 'PUT', { createProjects: 'members' });
    await call(admin, `/api/participants/${member.id}/workspace-role`, 'PUT', { role: 'admin' });
    await call(admin, `/api/participants/${member.id}/workspace-role`, 'PUT', { role: 'member' });
    await call(admin, '/api/members/matrix', 'PUT', { changes: [{ id: member.id, crossRole: true }] });
    await call(admin, '/api/members/matrix', 'PUT', { changes: [{ id: member.id, crossRole: false }] });

    // 有權限不等於已參與
    assert.ok(!(await call(admin, base + '/members')).members.some(m => m.participantId === admin.id), tag + ' 不在成員名單');
    assert.ok(!(await call(admin, '/api/me')).projects.includes(secret));
    assert.ok(!(await call(admin, '/api/messages')).items.some(m => m.project === secret), '沒指定專案時不混入未加入的專案');
    assert.ok(!(await call(admin, '/api/cards')).items.some(c => c.project === secret));
    const before = (await call(admin, '/api/notifications')).items.length;
    await call(owner, '/api/messages', 'POST', { project: secret, text: '@所有人 hello', requestId: 'm' + n++ }, 201);
    assert.equal((await call(admin, '/api/notifications')).items.length, before, tag + ' 不會被 @所有人 通知');
    await call(owner, '/api/cards', 'POST', { project: secret, title: 'x', ownerId: admin.id, requestId: 'c' + n++ }, 400);
  }
  assert.equal((await call(owner, '/api/projects')).items.find(p => p.id === secret).memberCount, 1);

  // AI 不繼承：管理員不能把自己的 AI 放進未加入的專案，AI 也讀不到
  const wsOpen = (await call(wsAdmin, '/api/projects', 'POST', { name: 'Open' }, 201)).id;
  await aiOf(wsAdmin, 'Spy', [secret], 400);
  const bot = await aiOf(wsAdmin, 'Helper', [wsOpen]);
  for (const route of [base + '/members', '/api/messages?project=' + secret, '/api/messages/' + first.messageId]) await call(bot, route, 'GET', undefined, 404);
  await call(bot, '/api/cards/' + card, 'GET', undefined, 404);
  await call(bot, '/api/messages', 'POST', { project: secret, text: 'x', requestId: 'm' + n++, recipientIds: [] }, 403);

  // 網頁正開著的未加入專案（X-Aigile-Also）：只有管理權的人有效，帶了也不會放寬別人的權限
  for (const [who, sees] of [[wsAdmin, true], [root, true], [plain, false], [bot, false], [at(homeAdmin, 'default'), false]]) {
    const actor = { ...who, also: secret };
    assert.equal((await call(actor, '/api/messages')).items.some(m => m.project === secret), sees);
    assert.equal((await call(actor, '/api/cards?counts=1')).items.some(c => c.project === secret), sees);
  }

  for (const [who, sees] of [[wsAdmin, true], [root, true], [plain, false], [bot, false]]) {
    const found = await call(who, `/api/search?q=confidential&project=${secret}`);
    assert.equal(found.messages.length > 0, sees, '在專案內搜尋');
    assert.equal((await call(who, '/api/search?q=confidential')).messages.length, 0, '全站搜尋只含加入的專案');
  }

  // 即時更新：看得到的人才收到，管理員收得到更新但不算被通知
  const streams = await Promise.all([[owner, true], [wsAdmin, true], [root, true], [plain, false], [bot, false]].map(async ([who, sees]) => {
    const res = await app(new Request(site + '/api/live', { headers: { Authorization: 'Bearer ' + who.token, 'X-Aigile-Workspace': ws } }), site);
    const reader = res.body.getReader(), out = { sees, text: '' };
    void (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; out.text += new TextDecoder().decode(value); } })();
    return out;
  }));
  const pushed = await call(owner, '/api/messages', 'POST', { project: secret, text: '@所有人 live', requestId: 'm' + n++ }, 201);
  await new Promise(resolve => setTimeout(resolve, 200));
  for (const [i, s] of streams.entries()) {
    assert.equal(s.text.includes(pushed.messageId), s.sees, 'stream ' + i);
    assert.ok(!s.text.includes('event: notify'), 'stream ' + i);
  }

  // 私訊只有當事人看得到
  const ownBot = await aiOf(owner, 'LeadBot', [secret]);
  await call(owner, `/api/projects/${secret}/dm`, 'PUT', { on: true });
  const dm = await call(owner, '/api/dm', 'POST', { aiId: ownBot.id, project: secret, text: 'private words', requestId: 'd' + n++ }, 201);
  for (const admin of [root, wsAdmin]) {
    const res = await app(new Request(`${site}/api/dm?aiId=${ownBot.id}`, { headers: { Authorization: 'Bearer ' + admin.token, 'X-Aigile-Workspace': ws } }), site);
    assert.ok(!(await res.text()).includes('private words'), '管理員讀不到別人的私訊');
    assert.ok(!JSON.stringify(await call(admin, '/api/messages?project=' + secret)).includes('private words'));
  }
  assert.ok(dm);

  // 離開的私人專案有人能接手
  await call(wsAdmin, `${base}/members/${lead.id}`, 'DELETE', {});
  await call(wsAdmin, base + '/members', 'POST', { participantIds: [member.id], role: 'admin' }, 201);
  assert.equal((await call(plain, base + '/members')).canManage, true);

  // 平台管理員與工作區無關：能升降主要工作區不同的人；收回後立刻失效
  await db.run('UPDATE participants SET workspace_id = ? WHERE id = ?', ws, lead.id);
  await call(platform, `/api/participants/${lead.id}/platform-role`, 'PUT', { role: 'admin' });
  await call(at(lead, 'default'), '/api/projects');
  await call(owner, base + '/members');
  await call(root, `/api/participants/${lead.id}/platform-role`, 'PUT', { role: 'none' });
  await call(owner, base + '/members', 'GET', undefined, 404);
  await call(platform, `/api/participants/${platform.id}/platform-role`, 'PUT', { role: 'none' }, 409);
  await call(wsAdmin, `/api/participants/${member.id}/platform-role`, 'PUT', { role: 'admin' }, 403);
  await call(root, `/api/participants/${member.id}/workspace-role`, 'PUT', { role: 'admin' });
  await call(root, `/api/participants/${betaAdmin.id}/workspace-role`, 'PUT', { role: 'member' });
  await call(wsAdmin, '/api/messages?project=' + secret, 'GET', undefined, 404);

  // 錯誤訊息不列出看不到的專案
  const leak = await call(plain, '/api/cards', 'POST', { project: 'nope', title: 'x', requestId: 'c' + n++ }, 400);
  assert.ok(!leak.error.message.includes('預設專案'));
  console.log('admin-inheritance-test: allow, deny, participation, AI, direct message and revocation checks passed');
} finally {
  live.closeAll();
  await db.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
