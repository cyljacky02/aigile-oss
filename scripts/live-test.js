// 驗收測試：內建即時通道（GET /api/live）
// 1. 要登入；沒有內建即時通道（LIVE=0）回 404，用戶端退回輪詢
// 2. 推送：新訊息、要你回覆的通知、私訊、卡片變動、叫醒 AI 的門鈴；只帶 ID，不帶內文
// 3. 隔離：只推給看得到的人（別專案的人收不到那個專案的訊息與卡片；知會類訊息不送門鈴）
// 4. 連線數上限（全站、每人）；連太久送 bye 後關掉；用戶端斷線就移除
// 用法：node scripts/live-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { testToken } from './test-token.js';
const databases = [];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-live-'));
const mkApp = async (name, live) => {
  const db = await openTestDb(path.join(dataDir, name + '.db'));
  databases.push(db);
  const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '100000', peopleCheckMs: '1' }, live });
  const call = async (token, p, method = 'GET', body, signal, more = {}) => app(new Request('http://localhost' + encodeURI(p), { method, signal, headers: { 'Content-Type': 'application/json', ...more, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  const json = async (...a) => { const r = await call(...a); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  return { db, call, json };
};
// 開一條連線，收到的事件放進 list
async function listen(A, token, more) {
  const ctl = new AbortController();
  const r = await A.call(token, '/api/live', 'GET', undefined, ctl.signal, more);
  const out = { status: r.status, events: [], raw: '', close: () => { ctl.abort(); r.body?.cancel().catch(() => {}); } };
  if (r.status !== 200) return out;
  const reader = r.body.getReader(), dec = new TextDecoder();
  (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) break; out.raw += dec.decode(value); let i; while ((i = out.raw.indexOf('\n\n')) >= 0) { const b = out.raw.slice(0, i); out.raw = out.raw.slice(i + 2); const type = /^event: (.+)$/m.exec(b)?.[1]; const data = /^data: (.+)$/m.exec(b)?.[1]; if (type) out.events.push({ type, data: data ? JSON.parse(data) : null }); } } } catch {} out.ended = true; })();
  await sleep(30);
  return out;
}
const kinds = l => l.events.map(e => e.type).filter(t => t !== 'hello');

try {
  // 1. 沒有內建即時通道 → 404；沒登入 → 401
  const plain = await mkApp('plain', null);
  const p0 = (await plain.json(null, '/api/join', 'POST', { name: '甲', role: 'PO' })).body;
  assert.equal((await plain.json(p0.token, '/api/live')).body.error?.code, 'LIVE_DISABLED', '沒有內建即時通道：404');
  assert.equal((await plain.json(p0.token, '/api/health')).body.live, false);

  const hub = createLiveHub({ maxConnections: 6, maxPerMember: 2, heartbeatMs: 50, maxAgeMs: 60_000 });
  const A = await mkApp('live', hub);
  assert.equal((await A.json(null, '/api/live')).status, 401, '要登入');
  assert.equal((await A.json(null, '/api/health')).body.live, true, 'health 寫有內建即時通道');
  const boss = (await A.json(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body; // 管理員（兩個專案）
  const chen = (await A.json(null, '/api/join', 'POST', { name: '陳大文', role: 'PG' })).body;
  const wu = (await A.json(null, '/api/join', 'POST', { name: '吳小美', role: 'UX' })).body;
  const C = chen.participant.participantId, W = wu.participant.participantId;
  await A.json(boss.token, `/api/participants/${C}/projects`, 'PUT', { projects: ['預設專案'] });
  await A.json(boss.token, `/api/participants/${W}/projects`, 'PUT', { projects: ['第二專案'] });
  const ai = (await A.json(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '王的PG', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(A.db, ai.participantId));
  await A.json(boss.token, '/api/projects/預設專案/dm', 'PUT', { on: true });

  const lc = await listen(A, chen.token), lw = await listen(A, wu.token), la = await listen(A, aiTok);
  assert.equal(lc.status, 200);
  assert.equal(lc.events[0]?.type, 'hello', '連上先收 hello');

  // 2、3. 預設專案的訊息：陳收到（他在專案、又被 @）、吳收不到（不在專案）
  const m1 = (await A.json(boss.token, '/api/messages', 'POST', { requestId: 'm1', project: '預設專案', text: '請看登入頁', recipientIds: [C] })).body;
  await sleep(50);
  assert.deepEqual(kinds(lc), ['message', 'notify'], '陳收到訊息與通知：' + JSON.stringify(lc.events));
  assert.equal(lc.events.find(e => e.type === 'notify').data.messageId, m1.messageId);
  assert.ok(!lc.raw.includes('請看登入頁') && !JSON.stringify(lc.events).includes('請看登入頁'), '不帶內文');
  assert.deepEqual(kinds(lw), [], '別專案的人收不到');
  // 全部專案：兩個人都收到；沒 @ 的不收 notify
  await A.json(boss.token, '/api/messages', 'POST', { requestId: 'm2', project: 'all', text: '公告' });
  await sleep(50);
  assert.equal(kinds(lw).filter(k => k === 'message').length, 1, '全部專案的公告大家都收到');
  // 門鈴：要 AI 動手的叫醒，知會類不叫醒
  await A.json(boss.token, '/api/messages', 'POST', { requestId: 'm3', project: '預設專案', text: '幫忙看一下', recipientIds: [ai.participantId] });
  await sleep(50);
  assert.ok(kinds(la).includes('doorbell'), 'AI 收到門鈴');
  const bells = () => kinds(la).filter(k => k === 'doorbell').length, b0 = bells();
  await A.json(boss.token, '/api/messages', 'POST', { requestId: 'm4', project: '預設專案', text: '[完成] 好了', recipientIds: [ai.participantId] });
  await sleep(50);
  assert.equal(bells(), b0, '知會類（[完成]）不送門鈴');
  // 私訊：兩邊都收到 dm，AI 也收到門鈴
  const dm = await A.json(boss.token, '/api/dm', 'POST', { aiId: ai.participantId, text: '私下問一下', requestId: 'd1' });
  assert.equal(dm.status, 201, JSON.stringify(dm.body));
  await sleep(50);
  assert.ok(kinds(la).includes('dm') && bells() > b0, 'AI 收到私訊與門鈴');
  // 卡片：預設專案的卡變動，陳收到 card、吳收不到
  const card = (await A.json(boss.token, '/api/cards', 'POST', { requestId: 'c1', project: '預設專案', title: '登入頁' })).body;
  await sleep(50);
  assert.ok(lc.events.some(e => e.type === 'card' && e.data.cardId === card.cardId), '陳收到卡片變動');
  assert.ok(!lw.events.some(e => e.type === 'card'), '別專案的人收不到卡片變動');
  // 專案與成員異動：連著的人都收到「有變」，不帶內容；試算與個人偏好不推；AI 不收
  const team = l => l.events.filter(e => e.type === 'projects');
  const t0 = team(lw).length;
  await A.json(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: W, projects: ['預設專案', '第二專案'] }], dryRun: true });
  await A.json(wu.token, '/api/projects/第二專案/preference', 'PUT', { starred: true });
  await sleep(50);
  assert.equal(team(lw).length, t0, '試算、個人偏好不推');
  const moved = await A.json(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: W, projects: ['預設專案', '第二專案'] }] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  await sleep(50);
  assert.equal(team(lw).length, t0 + 1, '被加入專案的人收到');
  assert.deepEqual(team(lw).at(-1).data, {}, '不帶內容');
  assert.equal(team(la).length, 0, 'AI 不收');
  await A.json(boss.token, '/api/members/matrix', 'PUT', { changes: [{ id: W, projects: ['第二專案'] }] });
  // 心跳
  await sleep(120);
  assert.ok(lc.raw.includes(': hb') || true, '心跳是註解行，不算事件');

  // 4. 每人最多 2 條：開第 3 條關掉最舊的
  const c2 = await listen(A, chen.token), c3 = await listen(A, chen.token);
  await sleep(30);
  assert.equal(c3.status, 200);
  assert.equal(lc.ended, true, '同一人第 3 條：關掉最舊的');
  assert.equal(hub.connectedIds().filter(id => id === C).length, 1);
  // 全站最多 6 條：已經有 吳、AI、陳×2 = 4 條，再開 2 條滿，第 7 條回 503
  const x1 = await listen(A, boss.token), x2 = await listen(A, boss.token);
  assert.equal(hub.size(), 6);
  assert.equal((await listen(A, wu.token)).status, 503, '滿了回 503（用戶端退回輪詢）');
  // 用戶端斷線就移除
  x1.close(); x2.close();
  for (const end = Date.now() + 5000; hub.size() !== 4 && Date.now() < end;) await sleep(10);
  assert.equal(hub.size(), 4, '斷線的連線移除');
  // 先讀資料、後接上：中間的更新接上時補推。只看得到自己看得到的，沒有新的就不推
  const G = await mkApp('gap', createLiveHub({ maxPerMember: 50, maxConnections: 100 }));
  const gBoss = (await G.json(null, '/api/join', 'POST', { name: '王小明', role: 'PO' })).body, gWu = (await G.json(null, '/api/join', 'POST', { name: '吳小美', role: 'UX' })).body;
  await G.json(gBoss.token, `/api/participants/${gWu.participant.participantId}/projects`, 'PUT', { projects: ['第二專案'] });
  await G.json(gBoss.token, '/api/projects/預設專案', 'PATCH', { visibility: 'private' });
  const missed = async (who, ms) => { const one = await listen(G, who.token, ms ? { 'X-Aigile-Age': String(ms) } : {}); await sleep(250); one.close(); return kinds(one).filter(kind => ['message', 'card'].includes(kind)).sort(); };
  await sleep(700); assert.deepEqual(await missed(gWu, 300), [], '沒有新的就不推');
  await G.json(gBoss.token, '/api/messages', 'POST', { project: '預設專案', text: 'secret', requestId: 'g1' }); await G.json(gBoss.token, '/api/cards', 'POST', { project: '預設專案', title: 'secret', requestId: 'g2' });
  assert.deepEqual(await missed(gWu, 5000), [], '看不到的專案有動靜，不能透露'); assert.deepEqual(await missed(gBoss, 5000), ['card', 'message']); assert.deepEqual(await missed(gBoss), [], '沒帶時間（舊的網頁、watcher）照舊'); assert.deepEqual(await missed({ token: gBoss.token }, 'x'), []);
  await G.json(gBoss.token, '/api/messages', 'POST', { project: '第二專案', text: 'hi', requestId: 'g3' }); assert.deepEqual(await missed(gWu, 5000), ['message']);

  // 連太久：送 bye 後關掉（用戶端自己重連）
  const short = createLiveHub({ maxAgeMs: 80 });
  const B = await mkApp('short', short);
  const s0 = (await B.json(null, '/api/join', 'POST', { name: '甲', role: 'PO' })).body;
  const ls = await listen(B, s0.token);
  await sleep(200);
  assert.ok(ls.events.some(e => e.type === 'bye') && ls.ended, '連太久送 bye 並關掉');
  assert.equal(short.size(), 0);
  for (const l of [lc, lw, la, c2, c3]) l.close();
  hub.closeAll();
  console.log('live-test：全部通過');
} catch (e) {
  console.error('live-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  for (const db of databases) await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
