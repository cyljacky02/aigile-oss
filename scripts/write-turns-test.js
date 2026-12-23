// 寫入排隊：同時間只有一個在寫、等外部服務時放行、背景工作自己排、忘了放行也不會卡死全站。
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { createWriteTurns, whileWaiting } from '../src/write-turns.js';

const turns = createWriteTurns();
let active = 0, most = 0;
const write = async () => { active++; most = Math.max(most, active); await wait(1); active--; };

await Promise.all(Array.from({ length: 20 }, (_, i) => turns.run(`w${i}`, async () => { await write(); await write(); })));
assert.equal(most, 1, '一次只有一個在寫');

// 裡面再呼叫另一支 API 不會等自己；失敗也會放行
assert.equal(await turns.run('outer', () => turns.run('inner', async () => 'nested')), 'nested');
await assert.rejects(turns.run('broken', async () => { throw new Error('x'); }), /x/);
assert.equal(await turns.run('after', async () => 'ok'), 'ok');

// 等外部服務時別人可以寫；裡面再等一次（例如先查目錄再算密碼）也可以；回來後仍然只有一個在寫
const order = [];
await Promise.all([
  turns.run('caller', async () => {
    order.push('ask');
    await whileWaiting(async () => { await wait(20); await whileWaiting(() => wait(5)); });
    await write();
    order.push('answered');
  }),
  ...Array.from({ length: 5 }, () => turns.run('other', async () => { await write(); order.push('other'); })),
]);
assert.deepEqual([order[0], order.at(-1), most], ['ask', 'answered', 1], order.join());
assert.equal(turns.busy(), false);

// 同時等兩個：先回來的會佔著，別人要陪著等另一個，所以直接擋下來
await assert.rejects(turns.run('parallel', () => Promise.all([whileWaiting(() => wait(1)), whileWaiting(() => wait(5))])), /兩個 whileWaiting/);
await wait(10);

// 背景工作等目前的請求寫完才開始
let background, late;
await turns.run('request', async () => {
  background = turns.apart('background', async () => { order.push('background'); });
  await write();
  order.push('request');
});
await background;
assert.deepEqual(order.slice(-2), ['request', 'background']);

// 請求結束後才回來的外部呼叫不會再佔住
await turns.run('request', async () => { late = whileWaiting(() => wait(20)); });
await late;
assert.equal(await turns.run('after late', async () => 'ok'), 'ok');

// 外部呼叫忘了包 whileWaiting：超過上限就放行
const strict = createWriteTurns({ maxHoldMs: 20 }), logged = [];
const error = console.error;
console.error = text => logged.push(text);
const stuck = strict.run('POST /slow', () => wait(200)), started = Date.now();
await strict.run('next', async () => {});
console.error = error;
assert.ok(Date.now() - started < 150, '不用等慢的那個結束');
assert.match(logged[0], /POST \/slow/);
await stuck;
console.log('write-turns-test：排隊、放行、背景工作和上限都正常');
