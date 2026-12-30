// 成員介紹的 6 支 API：回應內容、錯誤代碼、檢查順序和同時修改。隱私與通知的情境在 member-intro-test。
// 用法：node scripts/member-intro-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('intro-contract');
const { db, call, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', [A, B]), out = await person('Out', []);
  await db.run("INSERT INTO app_settings (key, value) VALUES ('project_leaders', ?)", JSON.stringify({ [A]: [lead.id] }));
  const bot = await ai(lead, 'Bot', [A]);
  const untrusted = ['fields.value', 'suggestions.value', 'suggestions.reason', 'suggestions.proposerName'];
  const intro = someone => `/api/participants/${someone.id}/intro`;
  const drop = (items, ...keys) => items.map(item => Object.fromEntries(Object.entries(item).filter(([key]) => !keys.includes(key))));

  // 讀：本人、同專案的人、管理員；其他人 404
  assert.deepEqual(await ok(amy, '/api/me/intro'), { fields: [], projects: [A, B], writable: [A, B], canEdit: true, suggestions: [], untrusted_content: untrusted });
  assert.deepEqual(await ok(lead, intro(amy)), { fields: [], projects: [A], writable: [A], canEdit: false, suggestions: [], untrusted_content: untrusted });
  assert.deepEqual(await ok(bot, intro(amy)), { fields: [], projects: [A], writable: [], canEdit: false, suggestions: [], untrusted_content: untrusted });
  await fails(404, 'NOT_FOUND', out, intro(amy));
  await fails(404, 'NOT_FOUND', lead, intro({ id: 'nope' }));
  await fails(404, 'NOT_FOUND', lead, intro(bot));

  // 改自己的
  const edit = (someone, target, edits) => [someone, target ? intro(target) : '/api/me/intro', 'PATCH', { edits }];
  await fails(403, 'FORBIDDEN', ...edit(bot, amy, []));
  await fails(403, 'FORBIDDEN', ...edit(lead, amy, 'nope'));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, 'nope'));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, Array(7).fill({ field: 'skills', value: '' })));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [{ field: 'nope', value: '' }]));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [null]));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [{ project: A, field: 'responsibility', value: 'x' }]));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [{ field: 'skills', value: 1 }]));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [{ field: 'skills', value: '😀'.repeat(201) }]));
  await fails(400, 'INVALID_REQUEST', ...edit(amy, null, [{ field: 'skills', value: 'a' }, { field: 'skills', value: 'b' }]));
  await ok(...edit(amy, null, [{ field: 'skills', value: '😀'.repeat(200) }]));
  assert.deepEqual((await ok(...edit(amy, null, []))).fields.length, 1, '沒有要改的也回目前內容');
  const saved = await ok(...edit(amy, null, [{ field: 'skills', value: '  SQL  ' }, { field: 'business', value: 'Sales' }]));
  assert.deepEqual(drop(saved.fields, 'updated_at').sort((a, b) => a.field.localeCompare(b.field)), [
    { project: '', field: 'business', value: 'Sales', updated_by: amy.id, updatedByName: 'Amy' },
    { project: '', field: 'skills', value: 'SQL', updated_by: amy.id, updatedByName: 'Amy' },
  ]);
  const count = async table => Number((await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n);
  assert.equal(await count('human_intro_profile_notices'), 0, '改自己的不通知');
  await ok(...edit(admin, amy, [{ field: 'contact', value: 'Slack' }]));
  assert.equal(await count('human_intro_profile_notices'), 1);
  const notice = (await db.all('SELECT recipient_id, reasons FROM notifications ORDER BY created_at')).at(-1);
  assert.deepEqual({ ...notice }, { recipient_id: amy.id, reasons: '["profileIntro"]' });

  // 專案裡的角色與分工
  const members = id => `/api/projects/${id}/member-intros`;
  const assign = (someone, id, target, body) => [someone, `${members(id)}/${target.id}`, 'PATCH', body];
  await fails(403, 'FORBIDDEN', out, members(A));
  await fails(403, 'FORBIDDEN', ...assign(bot, A, amy, {}));
  await fails(403, 'FORBIDDEN', ...assign(lead, B, amy, { role: 'PG' }));
  await fails(403, 'FORBIDDEN', ...assign(lead, A, { id: 'nope' }, { role: 'PG' }));
  await fails(403, 'FORBIDDEN', ...assign(lead, A, bot, { role: 'PG' }));
  await fails(403, 'FORBIDDEN', ...assign(lead, '__proto__', amy, { role: 'PG' }));
  await fails(400, 'INVALID_REQUEST', ...assign(lead, A, amy, {}));
  await fails(400, 'INVALID_REQUEST', ...assign(lead, A, amy, { role: 'x'.repeat(11) }));
  await fails(400, 'INVALID_REQUEST', ...assign(lead, A, amy, { role: 'PG', responsibility: 'x'.repeat(201) }));
  await fails(400, 'INVALID_REQUEST', ...assign(lead, A, amy, { role: 'PG', responsibility: null }));
  const messages = async () => (await db.all('SELECT m.author_id, m.text, m.project, i.new_role, i.new_responsibility FROM messages m JOIN human_intro_notices i ON i.message_id = m.id ORDER BY m.seq')).map(row => ({ ...row }));
  assert.deepEqual(await ok(...assign(lead, A, amy, { role: ' PG ', responsibility: ' API ' })), { ok: true });
  assert.deepEqual(await messages(), [{ author_id: lead.id, text: '[通知] 已更新 Amy 的專案角色與分工', project: A, new_role: 'PG', new_responsibility: 'API' }]);
  await ok(...assign(lead, A, amy, { role: 'PG' }));
  assert.equal((await messages()).length, 1, '沒有變就不寫、不通知');
  await ok(...assign(lead, A, amy, { role: 'QA' }));
  assert.deepEqual((await messages()).at(-1), { author_id: lead.id, text: '[通知] 已更新 Amy 的專案角色與分工', project: A, new_role: 'QA', new_responsibility: null }, '沒帶分工＝不變');
  await ok(...assign(amy, A, amy, { role: 'QA', responsibility: '' }));
  assert.equal((await messages()).length, 2, '改自己的不通知');
  assert.deepEqual((await db.all('SELECT text FROM project_events WHERE project_id = ? ORDER BY id', A)).map(row => row.text), ['Lead 更新 Amy 的專案角色：PG', 'Lead 更新 Amy 的專案角色：QA']);
  await ok(...assign(lead, A, amy, { role: 'QA', responsibility: 'API' }));
  const table = await ok(bot, members(A));
  assert.deepEqual(table.leaderNames, ['Lead']);
  assert.ok(table.untrusted_content.includes('members.responsibility'));
  const row = (list, who) => drop(list.members.filter(member => member.id === who.id), 'updatedAt')[0];
  assert.deepEqual(row(table, amy), { id: amy.id, name: 'Amy', kind: 'human', role: 'QA', responsibility: 'API', updatedBy: 'Lead', updatedByOther: true, canEdit: false });
  assert.deepEqual(row(await ok(lead, members(A)), lead), { id: lead.id, name: 'Lead', kind: 'human', role: '', responsibility: '', updatedByOther: false, canEdit: true });
  assert.equal(row(await ok(amy, members(A)), lead).canEdit, false);
  assert.ok(!('canEdit' in row(await ok(amy, members(B)), admin)), '專案沒有負責人時不帶這一欄');

  // 同時有人改了角色：整批取消、回 409
  const { query, get } = db;
  let raced = false;
  const race = async sql => {
    if (raced || !/FROM "?human_intro_fields\b/i.test(sql)) return;
    raced = true;
    await db.run("UPDATE app_settings SET value = value || ' ' WHERE key = 'project_roles'");
  };
  db.query = async (config, values) => { await race(config.text); return query(config, values); };
  db.get = async (sql, ...args) => { await race(sql); return get(sql, ...args); };
  await fails(409, 'CONFLICT', ...assign(lead, A, amy, { role: 'BA', responsibility: 'lost' }));
  Object.assign(db, { query, get });
  assert.ok(raced);
  assert.equal(row(await ok(lead, members(A)), amy).responsibility, 'API', '其他寫入也一起取消');

  // 唯讀的人改好幾項：先看第一項和權限，才看第二項
  await ok(admin, `/api/projects/${A}/members/${amy.id}`, 'PUT', { role: 'viewer' });
  await fails(403, 'READ_ONLY', amy, '/api/me/intro', 'PATCH', { edits: [{ field: 'skills', value: 'x' }, { field: 'nope', value: 'x' }] });
  await fails(400, 'INVALID_REQUEST', amy, '/api/me/intro', 'PATCH', { edits: [{ field: 'nope', value: 'x' }, { field: 'skills', value: 'x' }] });
  await ok(admin, `/api/projects/${A}/members/${amy.id}`, 'PUT', { role: 'member' });

  // AI 建議、本人決定
  const suggest = (someone, target, body) => [someone, `${intro(target)}/suggestions`, 'POST', body];
  await fails(400, 'INVALID_REQUEST', ...suggest(lead, amy, { field: 'skills', value: 'x' }));
  await fails(404, 'NOT_FOUND', ...suggest(bot, out, { field: 'skills', value: 'x' }));
  await fails(400, 'INVALID_REQUEST', ...suggest(bot, amy, { project: B, field: 'responsibility', value: 'x' }));
  await fails(400, 'INVALID_REQUEST', ...suggest(bot, amy, { field: 'skills', value: 'x', reason: 'x'.repeat(201) }));
  const one = await ok(...suggest(bot, amy, { field: 'skills', value: ' Go ', reason: ' saw it ' }));
  assert.deepEqual(Object.keys(one), ['id']);
  const two = await ok(...suggest(bot, amy, { project: A, field: 'responsibility', value: 'Review' }));
  assert.deepEqual((await ok(amy, '/api/me/intro')).suggestions, [
    { id: one.id, project: '', field: 'skills', value: 'Go', reason: 'saw it', proposed_by: bot.id, proposerName: 'Bot' },
    { id: two.id, project: A, field: 'responsibility', value: 'Review', reason: '', proposed_by: bot.id, proposerName: 'Bot' },
  ]);
  assert.deepEqual((await ok(admin, intro(amy))).suggestions, [], '只有本人看得到');
  const decide = (someone, id, resolution) => [someone, `/api/me/intro/suggestions/${id}`, 'POST', { resolution }];
  await fails(403, 'FORBIDDEN', ...decide(bot, one.id, 'accept'));
  await fails(400, 'INVALID_REQUEST', ...decide(amy, one.id, 'maybe'));
  await fails(400, 'INVALID_REQUEST', ...decide(lead, one.id, 'accept'));
  assert.deepEqual(await ok(...decide(amy, one.id, 'accept')), { ok: true });
  assert.deepEqual(await ok(...decide(amy, two.id, 'reject')), { ok: true });
  await fails(400, 'INVALID_REQUEST', ...decide(amy, one.id, 'reject'));
  const mine = await ok(amy, '/api/me/intro');
  assert.deepEqual(mine.suggestions, []);
  assert.equal(mine.fields.find(field => field.field === 'skills').value, 'Go');
  assert.equal(mine.fields.find(field => field.field === 'responsibility').value, 'API');
  assert.deepEqual((await db.all('SELECT resolution FROM human_intro_suggestions ORDER BY created_at')).map(item => item.resolution), ['accept', 'reject']);

  // 團隊頁的一行介紹：這個專案的分工在前，再來是業務、專長、決定、聯絡
  await ok(...edit(amy, null, [{ field: 'decisions', value: 'Budget' }]));
  const introOf = async (someone, query = '') => (await call(someone, '/api/team-status' + query)).body.members.find(member => member.participantId === amy.id)?.intro;
  assert.equal(await introOf(bot, `?project=${A}`), 'API · Sales · Go · Budget · Slack');
  assert.equal(await introOf(admin), 'Sales · Go · Budget · Slack');
  await ok(...edit(amy, null, [{ field: 'business', value: '字'.repeat(200) }]));
  assert.equal([...await introOf(admin)].length, 150);
  console.log('member-intro-contract-test：全部通過');
} catch (error) {
  console.error('member-intro-contract-test 失敗：', error.stack);
  process.exitCode = 1;
} finally {
  await kit.close();
}
