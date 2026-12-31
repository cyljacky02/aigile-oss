// 寫入卡片之前的共用檢查：密鑰、唯讀、搬到唯讀的專案、把唯讀的人設成負責人；先檢查哪一個。另外：誰能備份和匯入。
// 用法：node scripts/card-write-rules-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', B = '第二專案', kit = await contractKit('card-write-rules', { peopleCheckMs: '1', projectsCheckMs: '1' }), { db, call, ok, person, ai } = kit;
const code = ({ status, body }) => (status < 300 ? 'ok' : `${status} ${body.error.code}`), SECRET = `/api/setup/p_abc.${'x'.repeat(20)}`;
const refresh = () => db.run("UPDATE app_settings SET value = value || 'x' WHERE key IN ('people_ver', 'projects_ver')").then(() => new Promise(done => setTimeout(done, 5)));

try {
  const boss = await kit.signIn(await person('Boss', [A, B])), amy = await person('Amy', [A, B]), reader = await person('Reader', [A, B]), single = await person('Single', [B]), onlyA = await person('OnlyA', [A]), bot = await ai(reader, 'Bot', [A, B]), onlyB = await person('OnlyB', [B]), nobody = await person('Nobody', []);
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: reader.id, readOnlyIn: [B] }, { id: single.id, readOnlyIn: [B] }] });
  let n = 0; const create = (who, body) => call(who, '/api/cards', 'POST', { requestId: `r${++n}`, title: 'x', ...body }).then(code);

  // ---------- 建卡 ----------
  assert.deepEqual([await create(amy, { project: A }), await create(reader, { project: A }), await create(reader, { project: B }), await create(bot, { project: B }), await create(bot, { project: A })], ['ok', 'ok', '403 READ_ONLY', '403 READ_ONLY', 'ok']);
  // 沒說哪個專案：只在一個專案就是它；在好幾個，任何一個唯讀都不行
  const vague = {}; for (const who of [amy, reader, single, onlyA, nobody]) vague[who.name] = [await create(who, {}), await create(who, { project: 'nope' }), await create(who, { project: '' })]; const [NO, RO] = ['400 INVALID_REQUEST', '403 READ_ONLY']; assert.deepEqual(vague, { Amy: [NO, NO, NO], Reader: [RO, RO, RO], Single: [RO, RO, RO], OnlyA: ['ok', NO, 'ok'], Nobody: [NO, NO, NO] });
  // 負責人、決策者是唯讀的人；別的專案的唯讀不算
  assert.deepEqual([await create(boss, { project: B, ownerId: reader.id }), await create(boss, { project: B, ownerId: bot.id }), await create(boss, { project: A, ownerId: reader.id }), await create(boss, { project: B, type: '決策', question: 'q', options: ['a', 'b'], deciderId: reader.id }), await create(boss, { project: B, toId: reader.id })], ['400 READ_ONLY_MEMBER', '400 READ_ONLY_MEMBER', 'ok', '400 READ_ONLY_MEMBER', '400 READ_ONLY_MEMBER']);
  const refused = await call(boss, '/api/cards', 'POST', { requestId: 'm', title: 'x', project: B, ownerId: reader.id }); assert.equal(refused.body.error.message, `Reader 在「${B}」是唯讀，不能當負責人、交接對象或決策者。`);
  assert.equal(await create(onlyB, { ownerId: reader.id }), '400 READ_ONLY_MEMBER', '沒寫專案，但他只在一個');
  // 密鑰：哪個欄位、多深都要找到，而且比唯讀先說
  assert.deepEqual([await create(amy, { project: A, title: SECRET }), await create(amy, { project: A, extra: { deep: [SECRET] } }), await create(reader, { project: B, title: SECRET })], ['400 SECRET_IN_TEXT', '400 SECRET_IN_TEXT', '400 SECRET_IN_TEXT']);

  // ---------- 改卡 ----------
  const cardIn = async project => { const { cardId } = await ok(boss, '/api/cards', 'POST', { requestId: `c${++n}`, title: 'Card', project }); return cardId; }, a = await cardIn(A), b = await cardIn(B), versionOf = async id => (await ok(boss, `/api/cards/${id}`)).version, edit = async (who, id, body) => code(await call(who, `/api/cards/${id}`, 'PATCH', { version: await versionOf(id), ...body }));
  assert.deepEqual([await edit(reader, a, { title: 'New' }), await edit(reader, b, { title: 'New' }), await edit(bot, b, { title: 'New' })], ['ok', '403 READ_ONLY', '403 READ_ONLY'], '看卡片在哪個專案'); assert.deepEqual([await edit(reader, a, { project: B }), await edit(reader, b, { project: A })], ['403 READ_ONLY', '403 READ_ONLY'], '搬進、搬出唯讀的專案'); assert.equal(await edit(reader, b, { title: 'New', project: A }), '403 READ_ONLY', '不能靠內容裡的專案繞過');
  assert.deepEqual([await edit(boss, b, { ownerId: reader.id }), await edit(boss, a, { ownerId: reader.id }), await edit(amy, a, { title: SECRET })], ['400 READ_ONLY_MEMBER', 'ok', '400 SECRET_IN_TEXT']);
  assert.equal(code(await call(reader, `/api/cards/${b}`)), 'ok', '唯讀的人看得到');
  const garbled = await kit.app(new Request(`http://localhost/api/cards/${b}`, { method: 'PATCH', headers: { authorization: `Bearer ${reader.token}`, 'content-type': 'application/json' }, body: '{' }), 'http://localhost'); assert.equal((await garbled.json()).error.code, 'READ_ONLY', '內容壞掉也先說唯讀');
  // 每一支寫入都經過
  const writes = [['POST', 'handover'], ['POST', 'takeover'], ['POST', 'reject'], ['POST', 'verify'], ['POST', 'notes'], ['POST', 'messages'], ['PUT', 'board-status'], ['PUT', 'board-order'], ['POST', 'decide'], ['POST', 'defer'], ['POST', 'resume'], ['POST', 'parent-prompt'], ['PUT', 'release'], ['POST', 'release-group']]; for (const [method, action] of writes) assert.deepEqual([code(await call(reader, `/api/cards/${b}/${action}`, method, {})), code(await call(amy, `/api/cards/${b}/${action}`, method, { note: SECRET }))], ['403 READ_ONLY', '400 SECRET_IN_TEXT'], action);
  assert.equal(code(await call(boss, `/api/cards/${b}/handover`, 'POST', { toId: reader.id, version: await versionOf(b) })), '400 READ_ONLY_MEMBER');
  // 批次：這裡只查密鑰，唯讀由那支 API 逐張檢查
  const batch = async (who, id, more = {}) => { const reply = await call(who, '/api/cards/batch-parent', 'POST', { cards: [{ id }], parent: null, ...more }); return reply.body.results?.[0].error ?? code(reply); }; assert.deepEqual([await batch(reader, b), await batch(reader, a), await batch(reader, a, { project: B }), await batch(amy, a, { note: SECRET })], ['READ_ONLY', 'ok', 'ok', '400 SECRET_IN_TEXT']);
  // 建議也過這關：看內容寫的專案；沒寫的話，在任何專案唯讀都不行
  const suggest = (who, body) => call(who, '/api/suggestions', 'POST', { requestId: `s${++n}`, kind: 'create', title: 'x', why: 'y', ...body }).then(code); const suggested = [await suggest(reader, { project: A }), await suggest(reader, { project: B }), await suggest(reader, {}), await suggest(onlyA, {}), await suggest(boss, { project: B, ownerId: reader.id }), await suggest(amy, { project: A, why: SECRET })]; assert.deepEqual(suggested.slice(1, 3), ['403 READ_ONLY', '403 READ_ONLY']); assert.deepEqual(suggested.slice(4), ['400 READ_ONLY_MEMBER', '400 SECRET_IN_TEXT']); kit.note('suggestions', suggested); assert.equal(await suggest(onlyB, { ownerId: reader.id }), '400 INVALID_REQUEST', '建議不猜專案');
  // 找不到的卡片：專案卡號先說找不到；其他寫法交給後面。讀取也要找得到
  const missing = {}; for (const id of [a.replace(/\d+$/, '9999'), 'C-9999', 'nope', 'ZZZZ-1', '0', '-1']) missing[id] = [code(await call(reader, `/api/cards/${id}`)), code(await call(reader, `/api/cards/${id}`, 'PATCH', { title: 'x' })), code(await call(reader, `/api/cards/${id}`, 'PATCH', { title: SECRET }))]; const gone = '404 NOT_FOUND', later = [gone, gone, '400 SECRET_IN_TEXT'], first = [gone, gone, gone]; assert.deepEqual(missing, { [a.replace(/\d+$/, '9999')]: first, 'C-9999': later, nope: later, 'ZZZZ-1': first, 0: later, '-1': later });
  // 內容壞掉：這關不擋，由各支 API 說
  const raw = async (body, type = 'application/json') => { const response = await kit.app(new Request('http://localhost/api/cards', { method: 'POST', headers: { authorization: `Bearer ${amy.token}`, 'content-type': type }, body }), 'http://localhost'); return `${response.status} ${(await response.json()).error?.code}`; }; assert.deepEqual([await raw('{'), await raw('[]'), await raw('"x"'), await raw(JSON.stringify({ project: A, title: 'x'.repeat(400_000), requestId: 'big' }))], ['400 INVALID_REQUEST', '400 INVALID_REQUEST', '400 INVALID_REQUEST', '413 PAYLOAD_TOO_LARGE']); kit.note('null body', await raw('null'));

  // ---------- 誰能備份 ----------
  const backup = async who => code(await call(who, '/api/admin/backup/rows?table=projects')); assert.equal(await backup(amy), '403 NOT_ADMIN'); assert.equal(await backup(bot), '403 FORBIDDEN'); const allowed = 'ok'; assert.equal(await backup(boss), allowed);
  // 有他管不到的工作區，就不能整個備份出去
  await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", B); await refresh(); assert.equal(await backup(boss), allowed); await db.run('UPDATE participants SET projects = ? WHERE id = ?', A, boss.id); await refresh(); assert.equal(await backup(boss), allowed, '管理員看得到自己工作區的全部專案'); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", B); await refresh(); assert.equal(await backup(boss), allowed);
  await db.run("UPDATE participants SET is_admin = 1 WHERE id = ?", amy.id); await refresh(); assert.equal(await backup(amy), allowed); await db.run("UPDATE projects SET visibility = 'private' WHERE id = ?", B); await db.run('UPDATE participants SET projects = ? WHERE id = ?', A, amy.id); await refresh(); assert.equal(await backup(amy), allowed); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = ?", B); await refresh();
  const { id: team } = await ok(boss, '/api/workspaces', 'POST', { name: 'Team' }); await refresh(); assert.equal(await backup(boss), allowed); assert.equal(await backup(amy), '403 BACKUP_SCOPE', '不是平台管理員'); await db.run("INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES (?, ?, 'admin')", team, amy.id); await refresh(); assert.equal(await backup(amy), '403 BACKUP_SCOPE', '是那區的管理員也不行'); await db.run("UPDATE workspace_members SET role = 'member' WHERE workspace_id = ? AND participant_id = ?", team, boss.id); await refresh(); assert.equal(await backup(boss), '403 BACKUP_SCOPE', '平台管理員也要是每一區的管理員');
  await db.run("UPDATE workspace_members SET role = 'admin' WHERE workspace_id = ? AND participant_id = ?", team, boss.id); await db.run("INSERT INTO projects (id, name, created_by, created_at, workspace_id) VALUES ('prj_lost', 'Lost', 'x', 'x', 'ws_gone')").catch(error => kit.note('orphan project', error.message.slice(0, 60))); await refresh(); assert.equal(await backup(boss), '403 BACKUP_SCOPE', '工作區已經不在的專案'); await db.run("UPDATE projects SET purged_at = 'x' WHERE id = 'prj_lost'"); await refresh(); assert.equal(await backup(boss), allowed, '清除過的不算');
  // 其他工作區的私人專案，要他自己有加入
  await db.run("INSERT INTO projects (id, name, created_by, created_at, workspace_id, visibility) VALUES ('prj_team', 'Team only', 'x', 'x', ?, 'private')", team); await refresh(); assert.equal(await backup(boss), '403 BACKUP_SCOPE'); await db.run('UPDATE participants SET projects = ? WHERE id = ?', `${A},prj_team`, boss.id); await refresh(); assert.equal(await backup(boss), '403 BACKUP_SCOPE', '從預設工作區看不到，加入也一樣'); await db.run("UPDATE projects SET visibility = 'workspace' WHERE id = 'prj_team'"); await refresh(); assert.equal(await backup(boss), allowed);
  console.log('card-write-rules-contract-test：全部通過');
} finally { await kit.close(); }
