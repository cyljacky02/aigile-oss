// 讀取成本（PLAT-635）：排程每 10 分鐘跑，重工作（流程逾時／問答提醒、自動封存）每小時才做一次。
// 用法：node scripts/scheduled-cost-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-sched-'));
const raw = await openTestDb(path.join(dataDir, 'switch.db'));
let queries = 0;
const db = new Proxy(raw, { get(t, k) { const v = t[k]; if (typeof v !== 'function') return v; return (...a) => { if (['all', 'get', 'run', 'query'].includes(k)) queries++; return v.apply(t, a); }; } });
const make = config => createApp({ db, storage: dbStorage(raw), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', teamCacheMs: '0', ...config } });
const app = make({});
const measure = async opts => { queries = 0; const r = await app.runScheduled(opts); return { r, queries }; };

try {
  // 資料：開了新版流程的專案，300 張未完成、有逾時設定的卡，加 1 張驗收滿 8 天的已完成卡
  const at = new Date().toISOString(), old = new Date(Date.now() - 8 * 86400_000).toISOString();
  await raw.run("INSERT INTO app_settings (key, value) VALUES ('flowV2:預設專案', '{\"on\":true}') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  await raw.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<300) INSERT INTO cards (uid, title, status, created_by, project, proj_no, created_at, updated_at) SELECT 'u'||i, 'c'||i, '進行中', 'x', '預設專案', i, '${at}', '${at}' FROM n`);
  await raw.run(`INSERT INTO card_flows (card_seq, flow_id, revision, snapshot, set_by, at, state) SELECT seq, 'f', 1, '{"steps":[{"id":"s","name":"x","timeout":{"after":"4h"}}]}', 'x', '${at}', '{}' FROM cards`);
  const add = async (n, status) => raw.run("INSERT INTO cards (uid, title, status, created_by, project, proj_no, verified_by, verified_at, done_at, created_at, updated_at) VALUES (?, ?, ?, 'x', '預設專案', ?, 'x', ?, ?, ?, ?)", n, n, status, 1000 + Number(n.slice(1)), old, old, at, at);
  const state = async n => (await raw.get('SELECT status FROM cards WHERE uid = ?', n)).status;
  await add('a1', '已完成');

  // 啟動那次（force）：全部做，並記下時間
  const first = await measure({ force: true });
  assert.equal(first.r.cardsArchived, 1, '啟動那次做封存');
  assert.equal(await state('a1'), '已封存');
  assert(first.queries > 300, `啟動那次會逐張卡檢查逾時，查詢 ${first.queries}`);

  // 之後 10 分鐘一次的排程：重工作略過，查詢數跟卡片數無關
  await add('a2', '已完成');
  const light = await measure();
  assert.equal(light.r.cardsArchived, 0, '一小時內不重複封存');
  assert.equal(await state('a2'), '已完成');
  assert.equal(light.r.flowTimeouts, 0);
  assert.equal(light.r.flowQa, 0);
  assert(light.queries <= 30, `輕排程查詢數跟卡片數無關，實際 ${light.queries}`);

  // 滿一小時：重工作照做、逾時照樣會提醒到（一小時內的誤差）
  await raw.run("UPDATE app_settings SET value = ? WHERE key IN ('sched_at:archive', 'sched_at:flow-remind')", String(Date.now() - 3601_000));
  const hourly = await measure();
  assert.equal(hourly.r.cardsArchived, 1, '滿一小時補做封存');
  assert.equal(await state('a2'), '已封存');
  assert(hourly.queries > 300, `滿一小時逐張檢查，查詢 ${hourly.queries}`);

  // 剛做完又回到略過；兩份程式同時跑只有一份搶得到
  const [x, y] = await Promise.all([app.runScheduled(), app.runScheduled()]);
  assert.equal(x.cardsArchived + y.cardsArchived, 0);
  await raw.run("UPDATE app_settings SET value = ? WHERE key = 'sched_at:archive'", String(Date.now() - 3601_000));
  await add('a3', '已完成');
  const racers = await Promise.all([app.runScheduled(), app.runScheduled()]);
  assert.equal(racers.reduce((n, r) => n + r.cardsArchived, 0), 1, '同時兩份只有一份做');

  // SCHEDULE_HEAVY_MS=0：每次都做（測試與舊行為）
  const always = make({ scheduleHeavyMs: '0' });
  await add('a4', '已完成');
  assert.equal((await always.runScheduled()).cardsArchived, 1);
  console.log('scheduled-cost-test: ok');
} finally { await raw.close?.(); fs.rmSync(dataDir, { recursive: true, force: true }); }
process.exit(0);
