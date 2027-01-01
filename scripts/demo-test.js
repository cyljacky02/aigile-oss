// 驗收測試：一鍵載入示範資料，看完可清掉
// 1. 管理員載入：兩個示範專案（含跨專案同名 AI）、不同狀態卡、兩張等你批次驗收的卡、送審與審查紀錄、多程式庫、卡片示意圖附件、決策卡與說明頁新章節導覽
// 2. 示範資料都有標記；「清除示範資料」只刪它們，不動真資料（其他專案、真成員、你自己）
// 3. 示範專案裡有人發了真的訊息：清除時專案保留、那則訊息保留，只刪示範的
// 4. 示範內容是虛構的通用情境，成員名字都是「示範…」；示範成員不能登入
// 5. 只有管理員；已經載入時不能再載入
// 用法：node scripts/demo-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-demo-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'), { legacyProjects: false });
const docStorage = dbStorage(db);
const app = createApp({ db, storage: dbStorage(db), docStorage, docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0', peopleCheckMs: '1' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + encodeURI(p), { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})), raw: r };
};
const count = async t => (await db.get(`SELECT COUNT(*) AS n FROM ${t}`)).n;
const snapshot = async () => Object.fromEntries(await Promise.all([
  'participants', 'projects', 'messages', 'cards', 'card_log', 'card_msgs', 'notifications', 'message_recipients',
  'card_reviews', 'review_change_sets', 'review_change_parts', 'docs', 'doc_folders', 'card_attachments',
].map(async t => [t, await count(t)])));

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body;
  const chen = (await call(null, '/api/join', 'POST', { name: '陳大文', role: 'PG' })).body;
  const real = (await call(boss.token, '/api/me')).body.projects[0];
  // 真資料
  assert.equal((await call(boss.token, '/api/messages', 'POST', { requestId: 'r1', project: real, text: '真的訊息' })).status, 201);
  assert.equal((await call(boss.token, '/api/cards', 'POST', { requestId: 'r2', project: real, title: '真的卡' })).status, 201);
  const before = await snapshot();
  const meBefore = (await db.get('SELECT projects FROM participants WHERE id = ?', boss.participant.participantId)).projects;

  // 5. 只有管理員
  assert.equal((await call(chen.token, '/api/admin/demo', 'POST')).status, 403, '非管理員不能載入');
  assert.equal((await call(boss.token, '/api/admin/demo')).body.loaded, false);

  // 1. 載入與各項示範內容
  const r = await call(boss.token, '/api/admin/demo', 'POST');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call(boss.token, '/api/admin/demo', 'POST')).body.error?.code, 'DEMO_LOADED', '不能重複載入');
  const pj = r.body.projectId, pj2 = r.body.extraProjects?.[0];
  assert.ok(pj2, '有第二個示範專案用來展示跨專案同名成員');
  const me = (await call(boss.token, '/api/me')).body;
  assert.ok(me.projects.includes(pj) && me.projects.includes(pj2), '你看得到兩個示範專案');
  const pjs = (await call(boss.token, '/api/projects')).body.items;
  assert.equal(pjs.find(x => x.id === pj)?.repositories?.length, 2, '示範專案有多個程式庫');

  const cards = (await call(boss.token, `/api/cards?project=${pj}`)).body.items.filter(c => c.project === pj);
  const sts = new Set(cards.filter(c => c.type !== '決策').map(c => c.status));
  for (const s of ['待處理', '進行中', '待確認', '已完成', '受阻']) assert.ok(sts.has(s), '有「' + s + '」的卡');
  const batchVerify = cards.filter(c => c.type !== '決策' && c.status === '待確認' && c.waitFor?.participantId === boss.participant.participantId);
  assert.ok(batchVerify.length >= 2, '有至少兩張等你驗收的卡可批次驗收');
  assert.ok(cards.every(c => /^DEMO-\d+$/.test(c.cardId)), '卡號 DEMO-n：' + cards.map(c => c.cardId));

  // 送審與審查紀錄＋程式比較
  const signup = (await call(boss.token, `/api/cards/${cards.find(c => c.title === '報名表單').cardId}`)).body;
  assert.equal(signup.review?.state, 'passed', '示範卡有審查通過紀錄');
  assert.ok(signup.review?.history?.length >= 2, '有送審與通過紀錄');
  const rvChanges = (await call(boss.token, `/api/cards/${signup.cardId}/review-changes/${signup.review.roundId}`)).body;
  assert.ok(rvChanges.manifest?.files?.length >= 1, '打得開送審程式比較');

  // 卡片附件（示意圖）
  const mobile = (await call(boss.token, `/api/cards/${cards.find(c => c.title === '活動頁手機版排版').cardId}`)).body;
  assert.equal(mobile.attachments?.length, 1, '示範卡有示意圖附件');
  assert.match(mobile.attachments[0].name, /示意圖\.png$/);
  const dl = await app(new Request('http://localhost' + mobile.attachments[0].downloadUrl, { headers: { Authorization: `Bearer ${boss.token}` } }), 'http://localhost');
  assert.equal(dl.status, 200, '示意圖附件可下載');

  const dec = cards.find(c => c.type === '決策');
  assert.ok(dec, '有決策卡');
  const decD = (await call(boss.token, `/api/cards/${dec.cardId}`)).body;
  assert.equal(decD.decision.decider.participantId, boss.participant.participantId, '決策等你決定');
  assert.equal(decD.decision.options.length, 2);

  const msgs = (await call(boss.token, `/api/messages?project=${pj}&limit=50`)).body.items.filter(m => m.project === pj);
  assert.ok(msgs.length >= 8, '有一段對話與通知');
  assert.ok(msgs.some(m => m.author.memberType === 'human') && msgs.some(m => m.author.memberType === 'ai'), '人與 AI 的對話');
  assert.ok(msgs.some(m => /^\[需確認\]/.test(m.text)), '有 [需確認]');
  assert.ok(msgs.some(m => m.text.includes('/help/6') && m.text.includes('/help/7')), '有說明頁新章節導覽通知');
  assert.ok((await call(boss.token, '/api/notifications?status=pending')).body.items.some(n => n.project === pj), '你收到通知');
  const mail = (await call(boss.token, `/api/cards/${cards.find(c => c.title === '報名成功寄確認信').cardId}`)).body;
  assert.ok(mail.messageIds.length >= 4, '對話掛在卡上');

  // 4. 虛構、名字都是示範、跨專案同名、不能登入
  const demoPeople = await db.all('SELECT * FROM participants WHERE projects IN (?, ?)', pj, pj2);
  assert.equal(demoPeople.length, 4);
  assert.ok(demoPeople.every(p => p.name.startsWith('示範')), '名字都是示範…');
  const dupDevs = demoPeople.filter(p => p.name === '示範開發助手');
  assert.equal(dupDevs.length, 2, '兩個示範專案各有同名成員');
  assert.notEqual(dupDevs[0].code, dupDevs[1].code, '同名成員各自有不同短代碼');
  for (const p of demoPeople.filter(p => p.kind === 'ai')) assert.equal((await call(p.token, '/api/me')).status, 401, '示範 AI 的 Token 已過期');
  assert.ok(!(await db.get('SELECT 1 AS x FROM devices WHERE participant_id IN (?, ?, ?, ?)', ...demoPeople.map(p => p.id))), '示範成員沒有裝置登入');
  assert.ok(!(await db.get('SELECT 1 AS x FROM credentials WHERE participant_id IN (?, ?, ?, ?)', ...demoPeople.map(p => p.id))), '示範成員沒有密碼');

  // 2. 清除：回到原樣
  const c1 = await call(boss.token, '/api/admin/demo', 'DELETE');
  assert.equal(c1.status, 200, JSON.stringify(c1.body));
  assert.equal(c1.body.keptProject, false);
  assert.deepEqual(await snapshot(), before, '清除後跟載入前一樣（含附件與審查紀錄，真資料沒動）');
  assert.equal((await db.get('SELECT projects FROM participants WHERE id = ?', boss.participant.participantId)).projects, meBefore, '你的專案回到原樣');
  assert.ok(!(await db.get("SELECT 1 AS x FROM app_settings WHERE key IN ('demo_data', ?, ?, ?, ?, ?)", 'slug:' + pj, 'pcode:' + pj, 'pnomax:' + pj, 'repo:' + pj, 'pnomax:' + pj2)), '示範的設定也清掉');
  assert.equal((await call(boss.token, '/api/admin/demo', 'DELETE')).status, 404, '沒有示範資料');

  // 3. 示範專案裡有真的訊息：專案保留、真訊息保留
  const r2 = (await call(boss.token, '/api/admin/demo', 'POST')).body;
  const mine = await call(boss.token, '/api/messages', 'POST', { requestId: 'r3', project: r2.projectId, text: '我在示範專案發的真訊息' });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const c2 = (await call(boss.token, '/api/admin/demo', 'DELETE')).body;
  assert.equal(c2.keptProject, true, '有真資料就保留專案');
  const left = await db.all('SELECT id FROM messages WHERE project = ?', r2.projectId);
  assert.deepEqual(left.map(m => m.id), [mine.body.messageId], '只留真訊息');
  assert.equal(await count('cards'), before.cards, '示範卡都刪了');
  assert.equal((await db.all('SELECT name FROM participants')).filter(p => p.name.startsWith('示範')).length, 0, '示範成員都刪了'); // 名字欄位不分大小寫，Postgres 不能對它下 LIKE
  console.log('demo-test：全部通過');
} catch (e) {
  console.error('demo-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
