// 驗收測試：讀取成本
// ④ 成員表改成「有寫入才整張重讀」：雲端好幾份程式共用版本記號；沒寫入時只讀版本 1 列＋最近有活動的人
// ⑤ 個人待處理通知：索引順著讀、讀到 LIMIT 就停（不再整批讀出來排序）
// ① 團隊狀態：網頁 5 分鐘才輪詢一次、伺服器快取 180 秒
// 用法：node scripts/read-cost-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { explain, openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-readcost-'));
const raw = await openTestDb(path.join(dataDir, 'switch.db'));
// 數「整張成員表」被讀了幾次
let fullReads = 0;
const db = { ...raw, query: (sql, ...a) => { if (/^select .* from "participants" order by "participants"\.rowid asc$/.test(sql.text ?? sql)) fullReads++; return raw.query(sql, ...a); } };
const mk = () => createApp({ db, storage: dbStorage(raw), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', peopleCheckMs: '50' } });
const A = mk(), B = mk(); // 兩份程式共用同一個資料庫
const call = (app, token, p, method = 'GET', body) => app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost')
  .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
  const boss = (await call(A, null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const chen = (await call(A, null, '/api/join', 'POST', { name: '陳昭宇', role: 'PG' })).body;
  const C = chen.participant.participantId;
  // 暖身：新資料庫第一次載入會寫一次跨專案名單（一次性），先讓兩份程式都過了這一步
  for (let i = 0; i < 3; i++) { await call(B, boss.token, '/api/projects'); await call(A, boss.token, '/api/projects'); await call(B, boss.token, '/api/participants'); await call(A, boss.token, '/api/participants'); await sleep(70); }

  // 沒有寫入：過了檢查間隔也不整張重讀（修正前每 30 秒整張讀）
  fullReads = 0;
  for (let i = 0; i < 6; i++) { await sleep(70); await call(B, boss.token, '/api/participants'); await call(A, chen.token, '/api/participants'); }
  assert.equal(fullReads, 0, `沒寫入不整張重讀（讀了 ${fullReads} 次）`);

  // A 改了成員資料 → B 下一次檢查就看到（靠版本記號，不靠到期）
  await call(A, boss.token, `/api/participants/${C}/projects`, 'PUT', { projects: ['第二專案'] });
  await sleep(70);
  const seen = (await call(B, boss.token, '/api/participants')).body.items.find(p => p.participantId === C);
  assert.deepEqual(seen.projects, ['第二專案'], '另一份程式也看到新的所屬專案');
  assert.ok(fullReads >= 1 && fullReads <= 3, `有寫入才重讀（${fullReads} 次）`);

  // 在線狀態照樣更新：陳在 A 有動作，B 看得到他在線
  await raw.run('UPDATE participants SET last_seen_at = 0 WHERE id = ?', C); // 先當作很久沒來
  await call(A, boss.token, `/api/participants/${C}/projects`, 'PUT', { projects: ['預設專案'] }); await sleep(70);
  await call(B, boss.token, '/api/participants'); await call(A, boss.token, '/api/participants'); // 兩邊都因這次寫入重讀一次
  fullReads = 0;
  await call(A, chen.token, '/api/me'); // 陳上線（寫 last_seen_at）
  await sleep(70);
  const on = (await call(B, boss.token, '/api/participants')).body.items.find(p => p.participantId === C);
  assert.equal(on.isOnline, true, '在線狀態跟得上（只補最近有活動的人）');
  assert.equal(fullReads, 0, '補在線狀態不用整張重讀');

  // ⑤ 個人待處理通知：照索引順序讀，讀到 LIMIT 就停，不整批排序
  const sent = [];
  const N = createApp({ db: { ...raw, query: (config, values = []) => { sent.push([config.text, values]); return raw.query(config, values); } }, storage: dbStorage(raw), docText: '', config: { openJoin: '1' } });
  assert.equal((await call(N, chen.token, '/api/notifications?order=desc')).status, 200);
  const [text, values] = sent.find(([text]) => /^select .* from "notifications" .* order by .* limit/.test(text));
  const plan = await explain(raw, { text }, ...values);
  assert.match(plan, /Index Scan Backward using idx_notif_recipient/, '用個人通知索引：' + plan);
  assert.doesNotMatch(plan, /(?<!Incremental )Sort {2}\(/, '不整批排序：' + plan);
  const seenPlan = await explain(raw, 'SELECT id FROM participants WHERE last_seen_at > ?', Date.now());
  assert.match(seenPlan, /idx_participants_seen/, '在線狀態用 participants(last_seen_at) 索引：' + seenPlan);

  // 團隊狀態的待處理數：快取時間內不再讀通知，過了就重算
  const reads = [];
  const spy = { ...raw, query: (config, values = []) => { if (/from "notifications" .*"messages"/.test(config.text)) reads.push(config.text); return raw.query(config, values); } };
  const T = createApp({ db: spy, storage: dbStorage(raw), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', teamCacheMs: '1000' } });
  const say = i => call(T, boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: 'pend' + i, recipientIds: [C], text: '[通知] 給陳的第 ' + i + ' 則' });
  const pending = async () => { reads.length = 0; const r = await call(T, boss.token, '/api/team-status'); return [r.body.members.find(m => m.participantId === C).pendingCount, reads.length]; };
  for (let i = 1; i <= 5; i++) await say(i);
  await sleep(1100);
  assert.deepEqual(await pending(), [5, 1], '5 則待處理，讀 1 次');
  assert.deepEqual(await pending(), [5, 0], '快取時間內不再讀');
  await say(6); await sleep(1100);
  assert.deepEqual(await pending(), [6, 1], '過期重算，新通知算進去');

  // 卡片「可能過時」：很久沒更新、之後又有討論；新的討論算得到，已完成的不算
  const S = createApp({ db: spy, storage: dbStorage(raw), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', cardStaleHours: String(1 / 3600) } }); // 門檻 1 秒、快取約 17 毫秒
  const mkCard = async t => (await call(S, boss.token, '/api/cards', 'POST', { requestId: 'st' + t, project: '預設專案', title: t })).body;
  const ca = await mkCard('甲'), cb = await mkCard('乙'), cdone = await mkCard('已完成的');
  await call(S, boss.token, `/api/cards/${cdone.cardId}`, 'PATCH', { status: '已完成', version: cdone.version });
  const link = (cid, i) => call(S, boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: 'sl' + cid + i, cardId: cid, text: '討論 ' + cid + ' 第 ' + i + ' 則' });
  await sleep(1200);
  for (let i = 0; i < 3; i++) await link(ca.cardId, i);
  const hints = async () => { await sleep(30); const r = await call(S, boss.token, '/api/cards?status=open'); return new Set(r.body.items.filter(c => c.staleHint).map(c => c.cardId)); };
  let h = await hints();
  assert.ok(h.has(ca.cardId) && !h.has(cb.cardId), '甲有新討論 → 可能過時；乙沒有');
  h = await hints();
  assert.ok(h.has(ca.cardId), '標示照舊');
  await link(cb.cardId, 0);
  h = await hints();
  assert.ok(h.has(cb.cardId), '乙有新討論 → 乙也可能過時');
  assert.ok(!h.has(cdone.cardId), '已完成的卡不算');

  // ① 團隊狀態：網頁 5 分鐘輪詢、伺服器快取 180 秒
  const js = fs.readFileSync(new URL('../web/src/shared/live/logic.ts', import.meta.url), 'utf8');
  assert.match(js, /TEAM_POLL_MS = 300_000/, '網頁團隊狀態 5 分鐘輪詢一次');
  assert.match(js, /params\.now - params\.lastTeamPoll > TEAM_POLL_MS/, '輪詢判斷使用團隊狀態間隔');
  const src = fs.readFileSync(new URL('../src/app-config.ts', import.meta.url), 'utf8');
  assert.match(src, /TEAM_CACHE_MS_DEFAULT = 180_000/, '伺服器快取 180 秒');
  console.log('read-cost-test：全部通過');
} catch (e) {
  console.error('read-cost-test 失敗：', e.message, (e.stack.split('\n').find(l => l.includes('read-cost-test.js')) || '').trim());
  process.exitCode = 1;
} finally {
  await raw.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
