// 團隊狀態和收件匣：每個人在做什麼、斷線、待處理數、逾時沒回、等誰決定、誰看得到什麼；收件匣的每種來源；按「已處理」。
// 用法：node scripts/team-inbox-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('team-inbox-contract', { archiveEveryMs: '0', peopleCheckMs: '1' });
const { app, db, call, ok, fails, note, person, ai, pushed } = kit;
const A = '預設專案', B = '第二專案', HOUR = 3600_000;
try {
  await db.run("UPDATE app_settings SET value = ? WHERE key = 'isolation_since'", new Date(Date.now() - 10 * HOUR).toISOString());
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A, B]), amy = await person('Amy', [A]), ben = await person('Ben', [B]), viewer = await person('Viewer', [A]), out = await person('Out', []);
  const bot = await ai(lead, 'Bot', [A]), mate = await ai(lead, 'Mate', [A, B]), far = await ai(ben, 'Far', [B]), po = await ai(lead, 'Boss', [A]);
  await db.run("UPDATE participants SET role_key = 'PO' WHERE id = ?", po.id);
  await db.run("UPDATE participants SET code = 'C' || rowid"); // 代碼是隨機的，精簡版會寫出來
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: viewer.id, readOnlyIn: [A] }, { id: lead.id, leaderOf: [A] }] });
  await call(admin, `/api/participants/${amy.id}/project-roles`, 'PUT', { roles: { [A]: 'Tester' } });
  const everyone = [admin, lead, amy, ben, viewer, out, bot, mate, far];
  kit.online.push(admin.id, lead.id, amy.id, ben.id);
  let sent = 0;
  const send = async (who, text, more = {}) => (await ok(who, '/api/messages', 'POST', { project: A, text, requestId: `m-${++sent}`, ...more })).messageId;
  const team = (who, params = '') => call(who, `/api/team-status${params}`);
  const inbox = (who, params = '') => call(who, `/api/response-items${params}`);
  const all = async () => { for (const who of everyone) { for (const params of ['', `?project=${A}`]) { await team(who, params); await inbox(who, params); } } };

  await all(); // 什麼都還沒有
  for (const who of [amy, bot]) for (const path of ['team-status', 'response-items']) await call(who, `/api/${path}?project=${B}`);
  await fails(400, 'UNKNOWN_PARAM', lead, '/api/response-items?nope=1');

  // ---------- 每個人的狀態：卡片優先，沒有卡片看訊息標籤 ----------
  for (const [who, text, more] of [[amy, '[接單] Looking at it'], [ben, '[受阻] No access', { project: B }], [far, '[完成] All done', { project: B }], [mate, '[進度] In B', { project: B }], [mate, '[進度] Half way'], [po, 'No tag here'], [viewer, null]]) if (text) await send(who, text, more);
  let cards = 0;
  const card = async (more = {}, who = lead) => (await ok(who, '/api/cards', 'POST', { project: A, title: `Card ${++cards}`, requestId: `card-${cards}`, ...more })).cardId;
  const doing = await card({ ownerId: bot.id, status: '進行中' });
  await card({ ownerId: bot.id, status: '受阻' }); await card({ ownerId: bot.id, status: '待整理' }); await card({ ownerId: mate.id, status: '待處理' }); await card({ ownerId: mate.id, status: '進行中', project: B });
  await card({ ownerId: lead.id, status: '待確認' }); await card({ ownerId: bot.id, status: '待確認', waitForId: amy.id });
  await card({ type: '決策', question: 'Which color?', deciderId: amy.id, options: ['Red', 'Blue'] }); await card({ type: '決策', question: 'In B?', deciderId: ben.id, project: B }); await card({ type: '人類紀錄' });
  await all();

  // ---------- 工作記憶依專案 ----------
  await ok(bot, '/api/me/state', 'PUT', { currentTask: { title: 'Work', cardId: doing }, backlog: [{ title: 'Later' }] });
  await ok(mate, '/api/me/state', 'PUT', { currentTask: { title: 'In A', cardId: 'MAIN-4' }, backlog: [{ title: 'In B', cardId: 'SEC-1' }, { title: 'Old number', cardId: 'C-101' }, { title: 'No card' }] });
  await ok(mate, '/api/me/state', 'PATCH', { backlog: [{ title: 'Moved', cardId: 'MAIN-1' }, { title: 'Nowhere', cardId: 'MAIN-99' }, { title: 'No card' }] });
  for (const who of [lead, amy, ben, bot]) for (const project of ['', `?project=${A}`, `?project=${B}`]) await team(who, project);

  // ---------- 等人決定 ----------
  const ask = (text, more = {}, who = bot) => send(who, `[需確認] ${text}`, more);
  const toLead = await ask('For Lead?', { recipientIds: [lead.id], replyFrom: [lead.id] });
  const toAmy = await ask('For Amy?\n選項：\nA. Yes\nB. No', { recipientIds: [amy.id], replyFrom: [amy.id], cardId: doing });
  const open = await ask('For whoever leads?'), openB = await ask('No leader here?', { project: B }, far);
  await ask('For an AI', { recipientIds: [mate.id], replyFrom: [mate.id] }); // 問 AI 的不列
  const push = await ask('可以 push main 嗎？', { recipientIds: [lead.id], replyFrom: [lead.id], cardId: doing });
  const answered = await ask('Answered?', { recipientIds: [amy.id], replyFrom: [amy.id] }), byPo = await ask('Decided by PO?'), byBot = await ask('Bot replies?', { recipientIds: [amy.id], replyFrom: [amy.id] });
  await all();
  await send(amy, 'Yes', { replyToMessageId: answered }); await send(po, '[決策紀錄] Go', { replyToMessageId: byPo }); await send(mate, 'Me too', { replyToMessageId: byBot }); await send(lead, 'Someone else', { replyToMessageId: toAmy, recipientIds: [bot.id] });
  await all();

  // ---------- 按「已處理」 ----------
  const resolve = (who, id) => call(who, `/api/decisions/${id}/resolve`, 'POST');
  const plain = await send(lead, 'Not a question', { recipientIds: [bot.id, mate.id] });
  await fails(404, 'NOT_FOUND', lead, '/api/decisions/msg_nope/resolve', 'POST'); await fails(400, 'INVALID_REQUEST', lead, `/api/decisions/${plain}/resolve`, 'POST');
  for (const who of [bot, viewer, amy]) await resolve(who, openB);
  await resolve(viewer, open);
  pushed();
  for (const who of [lead, amy]) await resolve(who, open); // 第二次不改紀錄
  await app.flushBackground(); note('live after resolving', pushed().map(({ type, ids, data }) => [type, ids.length, data]));
  note('resolutions', await db.all('SELECT message_id, resolved_by FROM decision_resolutions ORDER BY resolved_at'));
  await all();

  // ---------- 斷線、待命、Token、逾時沒回 ----------
  const set = (who, columns) => db.run(`UPDATE participants SET ${Object.keys(columns).map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...Object.values(columns), who.id);
  const reload = async () => { await new Promise(resolve => setTimeout(resolve, 5)); await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", `${++sent}`); }; // 直接改資料庫，要讓程式重讀成員
  const now = Date.now(), day = new Date(now + 8 * HOUR).toISOString().slice(0, 10);
  await set(bot, { last_seen_at: now - 30 * 60_000, standby_at: now - 2 * HOUR }); await set(mate, { last_seen_at: now - 30 * 60_000, standby_at: 0, wake_at: now, wake_day: day, wake_count: 3 });
  await set(far, { last_seen_at: 0, wake_at: now, wake_day: '2020-01-01', wake_count: 9 }); await set(po, { token_expires_at: 1, standby_at: now, last_seen_at: now });
  for (const [i, { id }] of (await db.all('SELECT id FROM notifications WHERE message_id IN (?, ?) ORDER BY rowid', plain, toLead)).entries()) await db.run('UPDATE notifications SET created_at = ? WHERE id = ?', new Date(now - HOUR + i).toISOString(), id);
  await reload();
  const mask = items => items.map(({ name, isOnline, stale, standby, wakesToday, tokenExpired, tokenExpiringSoon, pendingCount, status }) => ({ name, isOnline, stale, standby, wakesToday, tokenExpired, tokenExpiringSoon, pendingCount, state: status?.state }));
  for (const who of [admin, lead, amy, ben]) for (const params of ['', `?project=${A}`]) { const { status, body } = await team(who, params); if (status === 200) note(`signals for ${who.name} ${params}`, { members: mask(body.members), unanswered: body.unanswered.map(({ name, messageId }) => [name, messageId]) }); }
  for (const [i, { id }] of (await db.all('SELECT id FROM notifications WHERE message_id = ? ORDER BY rowid', plain)).entries()) await db.run('UPDATE notifications SET created_at = ? WHERE id = ?', new Date(now - 9 * 24 * HOUR + i).toISOString(), id); // 專案頁只看 7 天內
  for (const params of ['', `?project=${A}`]) await team(lead, params);
  await ok(lead, `/api/my-ais/${mate.id}/force-stop`, 'POST'); for (const who of [lead, amy]) await team(who);
  await set(amy, { status: 'disabled' }); await set(mate, { status: 'deleted' }); await reload(); await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: ben.id, leaderOf: [B] }] });
  for (const who of [admin, lead, ben, bot]) for (const params of ['', `?project=${A}`, `?project=${B}`]) await team(who, params);
  await set(amy, { status: 'active' }); await set(mate, { status: 'active' }); await reload();

  // ---------- 精簡版 ----------
  for (const who of [lead, bot, ben]) for (const params of ['?brief=1', `?brief=1&project=${A}`]) await team(who, params);

  // ---------- 收件匣的其他來源 ----------
  await ok(out, `/api/projects/${A}/join-requests`, 'POST', { note: 'Let me in' });
  await ok(bot, '/api/suggestions', 'POST', { kind: 'create', project: A, title: 'New work', ownerId: amy.id, why: 'Because', requestId: 'sug-1' });
  await ok(bot, '/api/suggestions', 'POST', { kind: 'status', cardId: await card({ ownerId: amy.id, status: '進行中' }), status: '已完成', why: 'Done already', requestId: 'sug-2' });
  await ok(amy, `/api/projects/${A}/skills`, 'POST', { files: [{ path: 'SKILL.md', text: '---\nname: deploy-helper\ndescription: "Helps"\n---\nBody' }, { path: 'scripts/run.sh', text: 'echo hi' }] });
  await kit.signIn(admin); await ok(admin, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  await ok(amy, '/api/project-creation-requests', 'POST', { requestId: 'new-project', name: 'New project' });
  const step = (id, action, who, dependsOn, more = {}) => ({ id, name: id, scope: 'card', version: 2, action, skipWhen: 'never', dependsOn, assignee: { kind: 'person', id: who.id }, approval: { required: false, count: 1, allowAuthor: false, eligibleIds: [] }, ...more });
  await ok(admin, `/api/projects/${A}/flow-v2`, 'PUT', { on: true });
  await ok(admin, `/api/projects/${A}/workflow`, 'PUT', { mode: 'configured', baseRevision: (await ok(admin, `/api/projects/${A}/workflow`)).revision, repositories: [], flows: [{ id: 'main', name: 'Main', cardTypes: ['工作'], isDefault: true, emergency: false, steps: [step('build', 'custom', amy, []), step('check', 'custom', lead, ['build'], { conditions: { pass: [{ id: 'ok', type: 'approve', who: [{ kind: 'person', id: lead.id }] }] } }), step('pick', 'custom', lead, ['check'], { kind: 'decision', decision: { options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], who: [{ kind: 'person', id: lead.id }] } })] }] });
  const flowing = await card({ ownerId: amy.id });
  for (const who of [admin, lead, amy, ben, bot]) await inbox(who);
  await call(amy, `/api/cards/${flowing}/steps`, 'POST', { stepId: 'build', status: 'done' });
  await all();
  await ok(lead, `/api/cards/${flowing}/steps/check/decide`, 'POST', { conditionId: 'ok', result: 'approve' });
  for (const who of [admin, lead, amy]) await inbox(who);

  // ---------- 私人專案 ----------
  await ok(admin, `/api/projects/${B}/visibility`, 'PUT', { visibility: 'private' });
  for (const who of everyone) { await team(who); await inbox(who); }
  assert.ok(toAmy && push && toLead);
  console.log('team-inbox-contract-test：全部通過');
} finally {
  await kit.close();
}
