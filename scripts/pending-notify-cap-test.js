// 驗收測試：待處理通知不再無限累積
// 修正前：
//   - 回覆「已離開／停用／刪除」成員的訊息照樣給他一則通知，沒人會確認，永遠待處理（團隊狀態每次都讀它）
//   - 原訊息已不在的通知：未讀數算它、清單不列它 → 等待腳本一直被叫醒卻沒東西可處理
//   - 人類幾乎不確認通知，待處理越積越多，團隊狀態每次整批讀
// 用法：node scripts/pending-notify-cap-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.js';
import { testToken } from './test-token.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-t1-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const pendingOf = async id => (await db.get("SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND status = 'pending'", id)).n;
let seq = 0;
const say = (tok, body) => call(tok, '/api/messages', 'POST', { project: '預設專案', requestId: 'r' + (++seq), ...body });

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const wang = (await call(null, '/api/join', 'POST', { name: '王小明', role: 'UX' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(db, ai.participantId));
  const W = wang.participant.participantId;

  // B5：王小明離開後，回覆他的舊訊息不再給他通知
  await call(boss.token, `/api/participants/${W}/projects`, 'PUT', { projects: ['預設專案'] });
  const old = (await say(wang.token, { text: '我是王小明的舊訊息' })).body;
  assert.ok(old.messageId, '王小明的舊訊息發得出去：' + JSON.stringify(old).slice(0, 200));
  assert.equal((await call(wang.token, '/api/leave', 'POST', {})).status < 300, true, '王小明離開');
  const before = await pendingOf(W);
  assert.equal((await say(boss.token, { text: '回覆已離開的人', replyToMessageId: old.messageId })).status, 201);
  assert.equal(await pendingOf(W), before, '回覆已離開成員不產生通知（修正前多一則永遠待處理）');

  // B7：未讀數與清單都只包含這個工作區內仍可見的訊息，讀取計數不會確認通知。
  const bossId0 = boss.participant.participantId;
  const m = (await say(aiTok, { text: '給林志明', recipientIds: [bossId0] })).body;
  assert.equal((await call(boss.token, '/api/notifications/count')).body.pending, 1, '可見通知列入未讀數');
  await db.run('DELETE FROM messages WHERE id = ?', m.messageId); // 模擬手動清掉的訊息
  assert.equal((await call(boss.token, '/api/notifications/count')).body.pending, 0, '原訊息已不存在，未讀數歸零');
  assert.equal(await pendingOf(bossId0), 1, '計數不改動尚未處理的通知');
  assert.deepEqual((await call(boss.token, '/api/notifications?status=pending')).body.items, [], '清單不列它');
  assert.equal((await call(boss.token, '/api/notifications/count')).body.pending, 0, '清單與未讀數一致');

  // R1：每天一次自動確認——人類超過 7 天沒處理的、已離開成員的；AI 的不動
  await say(boss.token, { text: '給王小明（離開前就有的通知）', recipientIds: [] });
  await db.run("INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES ('n_left', ?, ?, '[\"mention\"]', ?)", W, old.messageId, new Date().toISOString());
  const bossId = boss.participant.participantId;
  const m2 = (await say(aiTok, { text: '給林志明', recipientIds: [bossId] })).body;
  const m3 = (await say(boss.token, { text: '給 AI 的舊通知', recipientIds: [ai.participantId] })).body;
  assert.ok(m2.messageId && m3.messageId, '測試資料：' + JSON.stringify([m2, m3]).slice(0, 300));
  const longAgo = new Date(Date.now() - 8 * 86400_000).toISOString();
  await db.run('UPDATE notifications SET created_at = ? WHERE message_id IN (?, ?)', longAgo, m2.messageId, m3.messageId);
  const m4 = (await say(aiTok, { text: '給林志明的新通知', recipientIds: [bossId] })).body;
  // 剛好在台灣 03:00～03:10 跑時排程本來就會做，這一項只在其他時間檢查（不然半夜跑全套會假失敗）
  const t = new Date();
  if (!(t.getUTCHours() === 19 && t.getUTCMinutes() < 10)) assert.equal(await app.autoAckPending(), 0, '不是台灣 03:00 那次排程就不做（一天只做一次）');
  const n = await app.autoAckPending(true);
  assert.equal(n, 2, '確認了 2 則：已離開成員的、人類 8 天前的');
  const st = async (rid, mid) => (await db.get('SELECT status FROM notifications WHERE recipient_id = ? AND message_id = ?', rid, mid)).status;
  assert.equal(await st(W, old.messageId), 'acked', '已離開成員的待處理確認掉');
  assert.equal(await st(bossId, m2.messageId), 'acked', '人類超過 7 天的確認掉');
  assert.equal(await st(bossId, m4.messageId), 'pending', '人類新的不動');
  assert.equal(await st(ai.participantId, m3.messageId), 'pending', 'AI 的就算舊也不動（AI 該處理）');
  const ts = (await call(boss.token, '/api/team-status')).body.members.find(x => x.participantId === bossId);
  assert.equal(ts.pendingCount, 1, '團隊狀態的待處理數跟著變少');
  assert.ok('pendingAutoAcked' in await app.runScheduled(), '排程有接上');
  // R2（PLAT-635 第 4 點）：AI 的「全部／角色廣播」通知超過 3 天也自動確認；@ 指名、私訊、回覆、新的都不動；只改狀態不刪資料
  const A = ai.participantId, d4 = new Date(Date.now() - 4 * 86400_000).toISOString(), d1 = new Date(Date.now() - 86400_000).toISOString();
  const ins = async (id, rid, reasons, at) => { const mid = (await say(boss.token, { text: '測試廣播 ' + id, recipientIds: [] })).body.messageId; await db.run('INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES (?,?,?,?,?)', id, rid, mid, reasons, at); };
  await ins('n_all_old', A, '["all"]', d4);
  await ins('n_all_new', A, '["all"]', d1);
  await ins('n_men_old', A, '["mention"]', d4);
  await ins('n_rep_old', A, '["reply"]', d4);
  await ins('n_dm_old', A, '["dm"]', d4);
  await ins('n_all_human', bossId, '["all"]', d4);
  const total = (await db.get('SELECT COUNT(*) AS n FROM notifications')).n;
  assert.equal(await app.autoAckPending(true), 1, '只確認 AI 3 天前的廣播 1 則');
  const stId = async id => (await db.get('SELECT status FROM notifications WHERE id = ?', id)).status;
  assert.equal(await stId('n_all_old'), 'acked', 'AI 超過 3 天的廣播確認掉');
  for (const id of ['n_all_new', 'n_men_old', 'n_rep_old', 'n_dm_old', 'n_all_human']) assert.equal(await stId(id), 'pending', id + ' 不動');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM notifications')).n, total, '不刪資料');
  assert.equal(await app.autoAckPending(true), 0, '再跑一次沒有東西可確認');
  console.log('pending-notify-cap-test：全部通過');
} catch (e) {
  console.error('pending-notify-cap-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
