// 卡號的每一種寫法（專案卡號、舊的 C-xxx、大小寫、前後空白），卡片的 API 都給一樣的結果。
// 用法：node scripts/card-number-spelling-test.js
import assert from 'node:assert/strict';
import { contractKit } from './contract-kit.mjs';

const A = '預設專案', kit = await contractKit('card-number-spelling', { peopleCheckMs: '1' }), { db, call, ok, fails, person } = kit;
try {
  const boss = await person('Boss', [A, '第二專案']), reader = await person('Reader', [A, '第二專案']), amy = await person('Amy', [A]);
  const { cardId, legacyId } = await ok(boss, '/api/cards', 'POST', { project: A, title: 'Card', requestId: 'c1', ownerId: reader.id });
  await ok(boss, '/api/members/matrix', 'PUT', { changes: [{ id: reader.id, readOnlyIn: [A] }] });
  const [code] = cardId.split('-'), read = () => db.get('SELECT title, status, owner_id, version FROM cards'), spellings = [cardId, legacyId].flatMap(id => [id, id.toLowerCase(), ` ${id}`, `${id} `, ` ${id.toLowerCase()}`, `\t${id}`]);
  await db.run('UPDATE cards SET owner_id = ?', reader.id);
  const before = await read(), edit = (who, id, body) => [who, `/api/cards/${id}`, 'PATCH', { version: before.version, ...body }];
  for (const id of spellings) {
    assert.equal((await call(boss, `/api/cards/${id}?brief=1`)).status, 200, `找得到：${JSON.stringify(id)}`);
    await fails(403, 'READ_ONLY', ...edit(reader, id, { title: 'changed' }));
    await fails(403, 'READ_ONLY', reader, `/api/cards/${id}/handover`, 'POST', { toId: amy.id });
    await fails(400, 'READ_ONLY_MEMBER', ...edit(boss, id, { ownerId: reader.id }));
    await fails(400, 'SECRET_IN_TEXT', ...edit(boss, id, { title: `/api/setup/p_abc.${'x'.repeat(20)}` }));
    assert.deepEqual(await read(), before, JSON.stringify(id));
  }
  for (const id of [`${code}-999`, 'C-999', 'c-999', 'nope']) await fails(404, 'NOT_FOUND', ...edit(boss, id, { title: 'x' }));
  for (const id of spellings) { const { version } = await read(); await ok(boss, `/api/cards/${id}`, 'PATCH', { title: `By ${id}`, version }); }

  console.log('card-number-spelling-test：全部通過');
} finally { await kit.close(); }
