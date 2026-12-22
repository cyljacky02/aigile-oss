// 驗收測試：別的程序（例如 admin-rescue）正在寫資料庫時，伺服器的寫入會等一下，不會馬上失敗
// 修正前：對方鎖住幾十毫秒，寫入就回 database is locked；流程通知已送到卻記成「傳送中」，10 分鐘後可能重複送出
// 用法：node scripts/sqlite-busy-test.js
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { openNodeDb } from '../src/db-node.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-busy-')), file = path.join(dir, 'switch.db');
const db = openNodeDb(file);
// 另一條連線佔住寫入鎖 300 毫秒（放在別的執行緒：node:sqlite 等鎖時會停住自己的執行緒）
const hold = () => new Promise((locked, bad) => {
  const w = new Worker(`const { workerData, parentPort } = require('node:worker_threads'); const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(workerData, { timeout: 2000 }); d.exec('BEGIN IMMEDIATE'); parentPort.postMessage('locked');
    setTimeout(() => { d.exec('COMMIT'); d.close(); }, 300);`, { eval: true, workerData: file });
  w.once('error', bad);
  w.once('message', () => locked({ released: new Promise(done => w.once('exit', done)) })); // 包成物件：直接傳 Promise 會變成等到放開才回來
});
const put = (key, value) => ['INSERT INTO app_settings (key, value) VALUES (?, ?)', [key, value]];
try {
  let lock = await hold();
  const [sql, args] = put('busy-run', '1');
  await db.run(sql, ...args);
  await lock.released;
  lock = await hold();
  await db.batch([put('busy-a', '1'), put('busy-b', '1')]);
  await lock.released;
  assert.equal((await db.all("SELECT key FROM app_settings WHERE key LIKE 'busy-%'")).length, 3);
  console.log('sqlite-busy-test：全部通過');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
