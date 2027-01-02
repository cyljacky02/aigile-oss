// 測試的同步查詢（browser-kit.js 的 get／sql／openStageDb）：這支在 worker 執行緒連資料庫，主執行緒用 Atomics.wait 停著等結果。
// 一次只留一條連線：換到別的暫存資料夾就關掉重連。連線規則（只准本機、schema 由資料夾決定）見 test-db.js
import { workerData } from 'node:worker_threads';
import { dropTestDb, peekTestDb } from './test-db.js';

const { done, port } = workerData;
let opened = '', db = null;
port.on('message', async ({ file, op, sql, args }) => {
  let reply;
  try {
    if (op === 'drop') {
      if (opened === file) { await db.close(); opened = ''; db = null; }
      await dropTestDb(file);
    } else if (opened !== file) {
      opened = '';
      await db?.close();
      db = await peekTestDb(file);
      opened = file;
    }
    reply = { value: op === 'drop' ? undefined : await db[op](sql, ...args) };
    // 測試直接改成員：跟別台伺服器改過一樣換版本記號，不然伺服器還會用記憶體裡的舊名單
    if (op === 'run' && /\b(participants|cloud_agents)\b/i.test(sql)) await db.run("INSERT INTO app_settings (key, value) VALUES ('people_ver', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", `test${Date.now()}${Math.random()}`);
  } catch (e) { reply = { error: e.message }; }
  port.postMessage(reply);
  Atomics.store(done, 0, 1);
  Atomics.notify(done, 0);
});
