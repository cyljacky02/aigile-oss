// 驗收測試：讀取／寫入量
//   - app_settings 前綴查詢用鍵範圍（走主鍵）、卡片計數用未結案狀態（走 idx_cards_status）：/api/projects 不把整張表讀出來
//   - 人類在線時間：前景 60 秒、背景分頁 5 分鐘才寫一次
// 照報告的規模塞資料（app_settings 300 列、cards 600 張），把 /api/projects 真的送出的查詢拿去看計畫
// 用法：node scripts/db-write-cost-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { explain, fullReads, openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-t1-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const sent = []; // 這一段送出的查詢
const spy = { ...db, all: (sql, ...args) => { sent.push([sql, args]); return db.all(sql, ...args); }, get: (sql, ...args) => { sent.push([sql, args]); return db.get(sql, ...args); }, query: (sql, args = []) => { sent.push([sql, args]); return db.query(sql, args); } }; // query：Drizzle 送出的，sql 是 { text }
const app = createApp({ db: spy, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
const call = async (token, p, method = 'GET', body, headers = {}) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const textOf = sql => sql.text ?? sql;
const count = async (sql, ...a) => (await db.get(sql, ...a)).n;

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const L = boss.participant.participantId;
  await call(boss.token, `/api/participants/${L}/projects`, 'PUT', { projects: ['預設專案', '第二專案'] });

  // ---- 塞資料：app_settings 300 列（大多是會一直長的 sq:、rprop:、prefs:、grants:、olink:）----
  const prefixes = ['sq', 'rprop', 'prefs', 'grants', 'olink'];
  for (let i = 0; i < 300; i++) await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT DO NOTHING', `${prefixes[i % 5]}:x${i}`, '{}');
  for (const pj of ['預設專案', '第二專案']) {
    await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `repo:${pj}`, JSON.stringify({ url: 'https://github.com/a/b', branch: 'main' }));
    await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', `dm:${pj}`, JSON.stringify({ on: true, by: L, at: '2026-10-20T00:00:00Z' }));
  }
  // ---- cards 600 張：100 張未結案、500 張已完成／已封存 ----
  const tpl = (await call(boss.token, '/api/cards', 'POST', { requestId: 'tpl', title: '樣板', project: '預設專案' })).body;
  assert.ok(tpl.cardId, JSON.stringify(tpl));
  const cols = (await db.all("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cards'")).map(c => c.name).filter(c => !['rowid', 'seq', 'uid', 'status', 'request_id', 'proj_no', 'project'].includes(c));
  for (let i = 0; i < 599; i++) {
    const st = i < 99 ? ['待處理', '進行中', '受阻'][i % 3] : i % 2 ? '已完成' : '已封存';
    await db.run(`INSERT INTO cards (uid, status, request_id, project, ${cols.join(',')}) SELECT ?, ?, ?, ?, ${cols.join(',')} FROM cards WHERE seq = ?`,
      'card_seed' + i, st, 'seed' + i, i % 2 ? '預設專案' : '第二專案', Number(tpl.legacyId.slice(2)) - 100);
  }
  const settingsRows = await count('SELECT COUNT(*) AS n FROM app_settings');
  const cardRows = await count('SELECT COUNT(*) AS n FROM cards');
  assert.ok(settingsRows >= 300 && cardRows === 600, `資料規模：app_settings ${settingsRows}、cards ${cardRows}`);

  // ---- R3：/api/projects 的查詢都要走索引，讀到的列數比整張表少 80% 以上 ----
  await db.run('ANALYZE');
  await call(boss.token, '/api/projects'); // 暖身：啟動後第一個請求會載入設定
  sent.length = 0;
  const pv = await call(boss.token, '/api/projects');
  assert.equal(pv.status, 200);
  const reads = sent.filter(([sql]) => /^\s*SELECT\b[\s\S]*\bFROM "?(app_settings|cards)\b/i.test(textOf(sql)));
  assert.ok(reads.some(([sql]) => /FROM "?app_settings/i.test(textOf(sql))) && reads.some(([sql]) => /FROM "?cards/i.test(textOf(sql))), '有讀設定和卡片：\n' + sent.map(([sql]) => textOf(sql)).join('\n'));
  let rows = 0;
  for (const [sql, args] of reads) {
    const plan = await explain(db, sql, ...args);
    assert.deepEqual(fullReads(plan, ['app_settings', 'cards']), [], `不能把整張表讀完：${textOf(sql)}\n${plan}`);
    rows += (await db.all(sql.text ? { text: sql.text } : sql, ...args)).length;
  }
  console.log(`  /api/projects：設定和卡片 ${reads.length} 句，回傳 ${rows} 列（兩張表共 ${settingsRows + cardRows} 列）`);
  assert.ok(rows <= (settingsRows + cardRows) * 0.2, `R3：回傳 ${rows} 列，太多`);
  assert.equal(pv.body.items.find(p => p.id === '預設專案').repo?.url, 'https://github.com/a/b', '畫面行為不變：程式庫照讀得到');
  assert.equal(pv.body.items.find(p => p.id === '預設專案').dm?.on, true, '畫面行為不變：私訊設定照讀得到');
  assert.equal(pv.body.items.reduce((n, p) => n + p.openCards, 0), 100, '畫面行為不變：未結案卡片數');
  // 卡片列表（R9）：預設不含已封存、status=open 只含未結案
  const lst = (await call(boss.token, '/api/cards?limit=200&counts=1')).body.items;
  assert.ok(lst.every(c => c.status !== '已封存'), '預設列表不含已封存');
  assert.ok((await call(boss.token, '/api/cards?status=open&limit=200')).body.items.every(c => !['已完成', '已封存'].includes(c.status)), 'status=open 只含未結案');

  // ---- R5：人類在線時間寫入間隔 ----
  const seenAt = async () => (await db.get('SELECT last_seen_at FROM participants WHERE id = ?', L)).last_seen_at;
  const setSeen = (ago, dev = null) => Promise.all([db.run('UPDATE participants SET last_seen_at = ? WHERE id = ?', Date.now() - ago, L)]);
  await setSeen(30_000); let t0 = await seenAt();
  await call(boss.token, '/api/me');
  assert.equal(await seenAt(), t0, 'R5：前景 30 秒內不寫（原本 20 秒就寫）');
  await setSeen(61_000); t0 = await seenAt();
  await call(boss.token, '/api/me');
  assert.ok(await seenAt() > t0, 'R5：前景超過 60 秒才寫');
  await setSeen(120_000); t0 = await seenAt();
  await call(boss.token, '/api/me', 'GET', undefined, { 'X-Aigile-Bg': '1' });
  assert.equal(await seenAt(), t0, 'R5：背景分頁 2 分鐘不寫');
  await setSeen(301_000); t0 = await seenAt();
  await call(boss.token, '/api/me', 'GET', undefined, { 'X-Aigile-Bg': '1' });
  assert.ok(await seenAt() > t0, 'R5：背景分頁超過 5 分鐘才寫');
  await setSeen(80_000);
  assert.equal((await call(boss.token, '/api/participants')).body.items.find(p => p.participantId === L).isOnline, true, 'R5：80 秒前活動仍算在線（門檻 90 秒）');

  console.log('c336: all checks passed');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
