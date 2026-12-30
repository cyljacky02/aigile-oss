// 看板欄位的 5 支 API，和卡片換欄：回應內容、錯誤代碼、檢查順序、卡片跟著搬。別的連線同時改的情境在 project-governance-test。
// 用法：node scripts/project-board-contract-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const kit = await contractKit('project-board-contract');
const { db, ok, fails, person, ai } = kit;
const A = '預設專案', B = '第二專案';
const board = `/api/projects/${A}/statuses`;
try {
  const admin = await person('Admin', [A, B]);
  const lead = await person('Lead', [A]), amy = await person('Amy', [A]), out = await person('Out', []);
  await ok(admin, '/api/members/matrix', 'PUT', { changes: [{ id: lead.id, leaderOf: [A] }] });
  const bot = await ai(lead, 'Bot', [A]);

  // 第一次讀會建立預設欄位
  const first = await ok(amy, board);
  assert.deepEqual([first.defaultLayout, first.canManage, first.items.map(item => item.name)], [true, false, ['待整理', '待處理', '進行中', '受阻', '待確認', '已完成']]);
  assert.equal((await ok(lead, board)).canManage, true);
  await ok(bot, board);
  const idOf = async name => (await ok(lead, board)).items.find(item => item.name === name).id;

  // 權限先於內容
  const writes = [['POST', '', {}], ['PATCH', '/1', {}], ['PUT', '/order', {}], ['DELETE', '/1', {}]];
  await fails(404, 'NOT_FOUND', lead, '/api/projects/nope/statuses');
  await fails(403, 'PROJECT_FORBIDDEN', out, board);
  for (const [method, path, body] of writes) {
    await fails(401, 'INVALID_TOKEN', null, board + path, method, body);
    await fails(404, 'NOT_FOUND', lead, `/api/projects/nope/statuses${path}`, method, body);
    for (const someone of [amy, bot, out]) await kit.call(someone, board + path, method, body);
    await kit.call(lead, `/api/projects/${B}/statuses${path}`, method, body);
  }

  // 新增
  const add = body => [lead, board, 'POST', body];
  const wrong = [{}, { category: 'x', name: 'x' }, { category: '待處理' }, { category: '待處理', name: 1 }, { category: '待處理', name: ' ' }, { category: '待處理', name: '😀'.repeat(21) }, { category: '待處理', name: 'a\nb' },
    { category: '待處理', name: '進行中' }, { category: '待處理', name: '待處理' }, { category: '待處理', name: 'x', color: 'pink' }, { category: '待處理', name: 'x', color: 1 }];
  for (const body of wrong) await fails(400, 'INVALID_REQUEST', ...add(body));
  const added = await ok(...add({ category: '待處理', name: ` ${'😀'.repeat(20)} ` }));
  assert.deepEqual([added.defaultLayout, added.items.length, added.items.at(-1).color, added.items.at(-1).position], [false, 7, 'indigo', 6]);
  await ok(...add({ category: '待處理', name: 'Later', color: 'violet' }));
  for (const name of ['c1', 'c2', 'c3', 'c4']) await ok(...add({ category: '進行中', name, color: null }));
  await fails(400, 'INVALID_REQUEST', ...add({ category: '進行中', name: 'c5' })); // 最多 12 欄

  // 順序
  const order = ids => [lead, `${board}/order`, 'PUT', { ids }];
  const ids = (await ok(lead, board)).items.map(item => item.id);
  for (const bad of [undefined, 'x', [], ids.slice(1), [...ids, ids[0]], [ids[0], ...ids.slice(0, -1)], ids.map(() => null)]) await fails(400, 'INVALID_REQUEST', ...order(bad));
  assert.deepEqual((await ok(...order([...ids].reverse().map(String)))).items.map(item => item.id), [...ids].reverse());
  await ok(...order(ids));

  // 卡片：沒選欄位的算在該類別的第一欄
  let made = 0;
  const newCard = async (status = '待處理', project = A, who = lead) => (await ok(who, '/api/cards', 'POST', { project, type: '工作', title: 'Card', status, requestId: `card-${++made}` })).cardId;
  const one = await newCard(), two = await newCard(), far = await newCard('待處理', B, admin);
  const later = await idOf('Later'), todo = await idOf('待處理'), doing = await idOf('進行中');
  const put = (card, statusId, who = lead) => [who, `/api/cards/${card}/board-status`, 'PUT', { statusId }];
  for (const bad of [undefined, 'x', 0, 1.5]) await fails(400, 'INVALID_REQUEST', ...put(one, bad));
  for (const bad of [999999, doing]) await fails(400, 'INVALID_REQUEST', ...put(one, bad));
  await fails(400, 'INVALID_REQUEST', ...put(far, later, admin));
  assert.deepEqual((({ statusId, statusName, version }) => [statusId, statusName, version])(await ok(...put(one, String(later)))), [later, 'Later', 2]);
  await ok(...put(one, later)); // 本來就在這一欄
  const shown = async () => Object.fromEntries((await ok(lead, `/api/cards?project=${A}`)).items.map(card => [card.cardId, card.statusName]));
  assert.deepEqual(await shown(), { [one]: 'Later', [two]: '待處理' });
  await ok(lead, `/api/cards?project=${A}&status=open&order=board`);

  // 改名、改類別、改顏色
  const patch = (id, body) => [lead, `${board}/${id}`, 'PATCH', body];
  await fails(404, 'NOT_FOUND', ...patch(999999, {}));
  await fails(404, 'NOT_FOUND', ...patch('x', {}));
  for (const body of [{ name: '' }, { name: 'c1' }, { category: 'x' }, { color: 'pink' }]) await fails(400, 'INVALID_REQUEST', ...patch(later, body));
  await fails(400, 'INVALID_REQUEST', ...patch(await idOf('已完成'), { category: '受阻', name: 'Done' })); // 必要的類別不能沒有
  for (const id of [later, todo]) await fails(409, 'STATUS_NOT_EMPTY', ...patch(id, { category: '受阻', name: 'Moved' }));
  await ok(...patch(later, { name: ' Soon ', color: 'red', id: 5, position: 0 }));
  await ok(...patch(later, {}));
  assert.equal((await ok(...patch(await idOf('c4'), { category: '受阻' }))).items.at(-1).category, '受阻');

  // 刪除：不存在 → 類別的最後一欄 → 欄數 → 目的欄位 → 還有卡片
  const remove = (id, body = {}) => [lead, `${board}/${id}`, 'DELETE', body];
  await fails(404, 'NOT_FOUND', ...remove(999999));
  await fails(409, 'LAST_REQUIRED', ...remove(await idOf('已完成'), { moveTo: 999999 }));
  await fails(404, 'NOT_FOUND', ...remove(later, { moveTo: 999999 }));
  await fails(404, 'NOT_FOUND', ...remove(later, { moveTo: later }));
  await fails(400, 'INVALID_REQUEST', ...remove(later, { moveTo: doing }));
  await fails(409, 'STATUS_NOT_EMPTY', ...remove(later));
  await fails(409, 'STATUS_NOT_EMPTY', ...remove(todo, { moveTo: null }));
  const before = await db.all('SELECT seq, board_order FROM cards ORDER BY seq');
  assert.equal((await ok(...remove(todo, { moveTo: String(later) }))).moved, 1, '沒選欄位的卡也一起搬');
  assert.deepEqual(await db.all('SELECT seq, board_order FROM cards ORDER BY seq'), before, '整欄併過去，順序照舊');
  assert.deepEqual(await shown(), { [one]: 'Soon', [two]: 'Soon' });
  assert.equal((await ok(...remove(await idOf('c1')))).moved, 0);
  await ok(lead, `/api/cards/${one}`);

  // 封存的專案
  await db.run('UPDATE projects SET archived = 1 WHERE id = ?', A);
  for (const [method, path, body] of writes) await kit.call(admin, board + path, method, body);
  await kit.call(admin, board);
  assert.deepEqual((await db.all('SELECT text FROM project_events WHERE text LIKE ? ORDER BY id', '%看板欄位%')).map(row => row.text), [
    `新增看板欄位「${'😀'.repeat(20)}」`, '新增看板欄位「Later」', ...['c1', 'c2', 'c3', 'c4'].map(name => `新增看板欄位「${name}」`), '調整看板欄位順序', '調整看板欄位順序',
    '更新看板欄位「Later」', '更新看板欄位「Soon」', '更新看板欄位「c4」', '移除看板欄位「待處理」', '移除看板欄位「c1」',
  ]);
  assert.equal((await db.get('SELECT board_revision FROM projects WHERE id = ?', A)).board_revision, 13);
  console.log('project-board-contract-test：全部通過');
} catch (error) {
  console.error('project-board-contract-test 失敗：', error);
  process.exitCode = 1;
} finally {
  await kit.close();
}
