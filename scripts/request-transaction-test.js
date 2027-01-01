// 請求＝交易：一次一個在寫（兩個伺服器也是）、錯誤整個回復、正常的拒絕也整個回復、只留 keepSoFar 之前的、提交後才通知、
// 等外部服務時別人可以寫、背景工作等提交、讀取不會被等鎖的寫入擋住、忘了離開交易會被切斷
// 用法：node scripts/request-transaction-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterCommit, afterSettled, keepSoFar, outsideTransaction, requestTransactions } from '../src/request-transaction.ts';
import { openOrm } from '../src/db/client.ts';
import { loginAttempts } from '../src/login/login-attempts.ts';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-tx-')), file = path.join(dir, 'switch.db');
const [db, other] = [await openTestDb(file), await openTestDb(file)]; // 兩個連線池＝兩個伺服器
class Refused extends Error {}
const [here, there] = [db, other].map(one => requestTransactions(one, { expected: error => error instanceof Refused }));
const value = async key => (await other.get('SELECT value FROM app_settings WHERE key = ?', key))?.value ?? null; // 從另一條連線看：只看得到提交的
const set = (key, text, on = db) => on.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, text);

try {
  // 讀出、改、寫回，兩個伺服器一起做
  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? here : there).run(async () => {
    const on = i % 2 ? db : other, n = Number((await on.get("SELECT value FROM app_settings WHERE key = 'n'"))?.value ?? 0);
    await wait(1);
    await set('n', String(n + 1), on);
  })));
  assert.equal(await value('n'), '40');

  // 錯誤回復，通知不送；清快取照做
  const heard = [];
  await assert.rejects(here.run(async () => {
    await set('half', '1'); await db.batch([['DELETE FROM app_settings WHERE key = ?', ['n']]]);
    afterCommit(() => heard.push('sent')); afterSettled(() => heard.push('settled'));
    throw new Error('bug');
  }), /bug/);
  assert.deepEqual([await value('half'), await value('n'), heard], [null, '40', ['settled']]);

  // 正常的拒絕也回復；keepSoFar 之前寫的和登記的通知留著。程式出錯時連它都不留
  const told401 = [];
  await assert.rejects(here.run(async () => { await set('fails', '1'); afterCommit(() => told401.push('fails')); keepSoFar(); await set('rest', '1'); afterCommit(() => told401.push('rest'), () => told401.push('no rest')); throw new Refused('401'); }), Refused);
  assert.deepEqual([await value('fails'), await value('rest'), told401], ['1', null, ['fails', 'no rest']]);
  await assert.rejects(here.run(async () => { await set('crash', '1'); keepSoFar(); throw new Error('bug'); }), /bug/); assert.equal(await value('crash'), null);
  await assert.rejects(here.run(async () => { await set('a1', '1'); keepSoFar(); await set('a2', '1'); keepSoFar(); keepSoFar(); await outsideTransaction(() => {}); await set('a3', '1'); keepSoFar(); await set('a4', '1'); throw new Refused('x'); }), Refused);
  assert.deepEqual(await Promise.all(['a1', 'a2', 'a3', 'a4'].map(value)), ['1', '1', '1', null], '等外部服務前後都算');

  // 請求裡呼叫另一支 API：那一支失敗只回復它自己的，外面的照常；等過外部服務也一樣
  const inner = [];
  await here.run(async () => {
    await set('outer', '1'); afterCommit(() => inner.push('outer'));
    for (const error of [new Refused('x'), new Error('bug')]) await assert.rejects(here.run(async () => { await set('inner', '1'); afterCommit(() => inner.push('inner'), () => inner.push('no inner')); afterSettled(() => inner.push('forget')); throw error; }));
    await assert.rejects(here.run(async () => { await set('inner1', '1'); keepSoFar(); await set('inner2', '1'); throw new Refused('x'); }), Refused);
    await assert.rejects(here.run(async () => { await outsideTransaction(() => {}); await set('inner3', '1'); throw new Refused('x'); }), Refused);
    await here.run(() => set('inner4', '1'));
    assert.equal((await db.get("SELECT value FROM app_settings WHERE key = 'inner'")), null);
    await set('outer2', '1');
  });
  assert.deepEqual(await Promise.all(['outer', 'inner', 'inner1', 'inner2', 'inner3', 'inner4', 'outer2'].map(value)), ['1', null, '1', null, null, '1', '1']);
  await assert.rejects(here.run(async () => { await here.run(() => set('inner5', '1')); keepSoFar(); await set('outer3', '1'); throw new Refused('x'); }), Refused); assert.deepEqual([await value('inner5'), await value('outer3')], ['1', null], '外面留的包含裡面寫的');
  assert.deepEqual(inner.filter(each => each !== 'forget'), ['no inner', 'no inner', 'outer']); assert.ok(inner.includes('forget'));

  // 猜密碼：算過的每一次，就算接著馬上被拒絕也留著
  const attempts = loginAttempts(openOrm(db)); for (let n = 1; n <= 3; n++) await assert.rejects(here.run(async () => { assert.equal(await attempts.reserve('guess'), n); throw new Refused('400'); }), Refused);

  // 同時的幾個讀取一起送，但看得到前面寫的；後面的寫入等讀取做完
  await here.run(async () => { const first = set('order', '1'), reads = [1, 2, 3].map(() => db.get("SELECT value FROM app_settings WHERE key = 'order'")), second = set('order', '2'); assert.deepEqual((await Promise.all(reads)).map(row => row.value), ['1', '1', '1']); await Promise.all([first, second]); });
  assert.equal(await value('order'), '2');

  // 接住一句失敗的 SQL 之後可以繼續；提交前別人看不到，提交後才通知
  await here.run(async () => {
    await set('kept', '1');
    await assert.rejects(db.run("INSERT INTO app_settings (key, value) VALUES ('kept', '2')"), { code: '23505' });
    await assert.rejects(db.batch([["INSERT INTO app_settings (key, value) VALUES ('batch', '1')", []], ["INSERT INTO app_settings (key, value) VALUES ('kept', '2')", []]]), { code: '23505' });
    await here.run(() => set('nested', '1')); // 裡面再呼叫另一支不會等自己
    afterCommit(async () => heard.push(await value('kept')));
    assert.equal(await value('kept'), null);
  });
  await wait(20);
  assert.deepEqual([await value('kept'), await value('batch'), await value('nested'), heard.at(-1)], ['1', null, '1', '1']);

  // 等外部服務：前面寫的先提交，別人可以寫；回來再開交易，之後的錯誤只回復後半
  let duringWait;
  await assert.rejects(here.run(async () => {
    await set('before', '1');
    await outsideTransaction(async () => { assert.equal(await value('before'), '1'); await there.run(() => set('during', '1', other)); duringWait = await value('during'); });
    await set('after', '1');
    throw new Error('late bug');
  }), /late bug/);
  assert.deepEqual([duringWait, await value('after')], ['1', null]);
  await assert.rejects(here.run(() => Promise.all([outsideTransaction(() => wait(5)), outsideTransaction(() => wait(10))])), /兩個 outsideTransaction/);

  // 背景工作：提交後用自己的交易；請求回復就不做
  let background;
  await here.run(async () => { background = here.background(async () => { heard.push(await value('request')); await set('background', '1'); }); await wait(10); await set('request', '1'); });
  await background;
  assert.deepEqual([heard.at(-1), await value('background')], ['1', '1']);
  let skipped;
  await assert.rejects(here.run(async () => { skipped = here.background(() => heard.push('never')); throw new Error('x'); }));
  await skipped; // 不做也要結束，不然等它的人會一直等
  assert.ok(!heard.includes('never'));

  // 很多寫入在等鎖時，讀取照樣有連線可以用
  let release;
  const holding = there.run(() => new Promise(resolve => { release = resolve; }));
  await wait(20);
  const queued = Array.from({ length: 30 }, () => here.run(() => set('queued', '1')));
  await wait(20);
  const asked = performance.now();
  await db.get('SELECT 1 AS x');
  assert.ok(performance.now() - asked < 200 && here.busy());
  release(); await holding; await Promise.all(queued);
  assert.equal(here.busy(), false);

  // 連線在交易中斷掉：回復，下一個請求照常
  await assert.rejects(here.run(async () => {
    await set('cut', '1');
    const { pid } = await db.get('SELECT pg_backend_pid() AS pid');
    await other.get('SELECT pg_terminate_backend(?::int) AS x', pid);
    await wait(50);
    await set('cut', '2');
  }));
  assert.equal(await value('cut'), null);
  await here.run(() => set('alive', '1'));
  assert.equal(await value('alive'), '1');
  // 忘了離開交易就去等：資料庫會在上限後切斷，不會卡死全站
  await here.run(async () => assert.equal((await db.get("SELECT current_setting('idle_in_transaction_session_timeout') AS x")).x, '30s'));

  // 沒有等的查詢也要在提交前做完；同時的幾句各自有保護，一句失敗不影響其他
  await here.run(() => { for (const key of ['loose1', 'loose2', 'loose3']) void set(key, '1'); });
  assert.deepEqual(await Promise.all(['loose1', 'loose2', 'loose3'].map(value)), ['1', '1', '1']);
  const together = await here.run(() => Promise.allSettled([set('side1', '1'), db.run("INSERT INTO app_settings (key, value) VALUES ('kept', '2')"), set('side2', '1')]));
  assert.deepEqual([together.map(one => one.status), await value('side1'), await value('side2')], [['fulfilled', 'rejected', 'fulfilled'], '1', '1']);

  // 等外部服務會提交一次：那次的通知和清快取只做一次。丟出 undefined 也算失敗
  const once = [];
  await here.run(async () => {
    afterCommit(() => once.push('sent')); afterSettled(() => once.push('settled'));
    await outsideTransaction(() => {});
    await set('twice', '1');
  });
  assert.deepEqual(once, ['settled', 'sent']);
  await assert.rejects(here.run(async () => { await set('nothing', '1'); return Promise.reject(undefined); }));
  assert.equal(await value('nothing'), null);

  // 資料庫在開始或提交時出錯（假的連線）：丟掉那條連線、還位子；提交失敗不能通知，也不能當作成功
  const broken = failing => {
    const released = [], client = { on() {}, off() {}, release: error => released.push(error?.message), query: async sql => { if (sql.startsWith(failing)) throw new Error('down'); return { rows: [], rowCount: 0 }; } };
    return { released, transactions: requestTransactions({ pool: { options: { max: 2 }, connect: async () => client } }) };
  };
  const begin = broken('BEGIN'), commit = broken('COMMIT'), told = [];
  for (let i = 0; i < 2; i++) await assert.rejects(begin.transactions.run(() => told.push('ran')), /down/);
  assert.deepEqual([begin.released, begin.transactions.busy()], [['down', 'down'], false]);
  await assert.rejects(commit.transactions.run(() => { afterCommit(() => told.push('sent'), () => told.push('skipped')); afterSettled(() => told.push('settled')); }), /down/);
  assert.deepEqual([told, commit.released], [['settled', 'skipped'], ['down']]);
  console.log('request-transaction-test：全部通過');
} finally {
  await db.close(); await other.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
