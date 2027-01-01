// 驗收測試：風格記在帳號、頂欄搜尋訊息（看得到的範圍跟訊息列表一樣）
// 用法：node scripts/search-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { testToken } from './test-token.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-search-'));
const db = await openTestDb(path.join(dataDir, 'switch.db'));
const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', teamCacheMs: '0' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let n = 0;
const msg = (tok, project, text) => call(tok, '/api/messages', 'POST', { requestId: 'm' + (++n), project, text });
const q = s => encodeURIComponent(s);

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const huang = (await call(null, '/api/join', 'POST', { name: '張書豪', role: 'PG' })).body;
  const H = huang.participant.participantId;
  await call(boss.token, `/api/participants/${H}/projects`, 'PUT', { projects: ['第二專案'] });

  // 風格：預設 a；改 c 之後 /api/me 帶回；亂填擋下；AI 不能設
  assert.equal((await call(boss.token, '/api/me')).body.prefs.style, 'a', '預設清爽');
  assert.equal((await call(boss.token, '/api/me/prefs', 'PUT', { style: 'z' })).status, 400);
  assert.equal((await call(boss.token, '/api/me/prefs', 'PUT', { style: 'c' })).body.prefs.style, 'c');
  assert.equal((await call(boss.token, '/api/me')).body.prefs.style, 'c', '記在帳號');
  assert.equal((await call(huang.token, '/api/me')).body.prefs.style, 'a', '別人不受影響');
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '小助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(db, ai.participantId));
  assert.equal((await call(aiTok, '/api/me/prefs', 'PUT', { style: 'b' })).status, 403, 'AI 沒有網頁風格');

  // 搜尋訊息
  await msg(boss.token, '預設專案', '平台的藍莓計畫今天開工');
  await msg(boss.token, '第二專案', '第二專案的藍莓報表');
  await msg(huang.token, '第二專案', '藍莓測試 100%_完成');
  assert.equal((await call(boss.token, `/api/search/messages?q=${q('藍')}`)).status, 400, '至少 2 個字');
  let r = await call(boss.token, `/api/search/messages?q=${q('藍莓')}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 3, '管理員三則都找得到');
  assert.equal(r.body.items[0].text, '藍莓測試 100%_完成', '新的在前');
  // % 和 _ 當一般字，不是萬用字元
  assert.equal((await call(boss.token, `/api/search/messages?q=${q('0%_完')}`)).body.items.length, 1, '% _ 照字面找');
  assert.equal((await call(boss.token, `/api/search/messages?q=${q('藍_')}`)).body.items.length, 0, '_ 不是萬用字元');
  // 搜尋結果一定是訊息列表看得到的（每個人各自比對）
  for (const [who, tok] of [['劉', boss.token], ['黃', huang.token]]) {
    const list = (await call(tok, '/api/messages?limit=100')).body.items;
    const seen = new Set(list.map(m => m.messageId));
    const hits = (await call(tok, `/api/search/messages?q=${q('藍莓')}`)).body.items;
    assert.ok(hits.every(m => seen.has(m.messageId)), `${who}：搜尋不能多出看不到的訊息`);
    assert.equal(hits.length, list.filter(m => m.text.includes('藍莓')).length, `${who}：看得到的都找得到`);
  }
  // 專案篩選
  assert.ok((await call(boss.token, `/api/search/messages?q=${q('藍莓')}&project=${q('預設專案')}`)).body.items.every(m => m.project === '預設專案'), '可限定專案');

  // 讀取上限。每類最多 20 筆；至少 2 字；每人每分鐘最多 10 次（人類、AI 都算；網頁一次 Enter 走 /api/search 算 1 次）
  const chen = (await call(null, '/api/join', 'POST', { name: '陳昭宇', role: 'PG' })).body;
  await call(boss.token, `/api/participants/${chen.participant.participantId}/projects`, 'PUT', { projects: ['預設專案'] });
  for (let i = 1; i <= 25; i++) await call(boss.token, '/api/cards', 'POST', { requestId: 'k' + i, project: '預設專案', title: `草莓任務 ${i}` });
  for (let i = 1; i <= 25; i++) await msg(boss.token, '預設專案', `草莓訊息 ${i}`);
  // 網頁合併搜尋：一頁各 20 筆、回卡片真正總數；載入更多接著抓到全部（沒有 20 筆上限），第一次才算 1 次
  r = await call(chen.token, `/api/search?q=${q('草莓')}`);
  assert.equal(r.status, 200); assert.equal(r.body.cards.length, 20, '卡片第一頁 20 筆'); assert.equal(r.body.cardTotal, 25, '卡片總數 25'); assert.equal(r.body.cardsMore, true);
  assert.equal(r.body.messages.length, 20, '訊息第一頁 20 筆'); assert.equal(r.body.messagesMore, true); assert.ok(r.body.nextBefore, '有下一頁起點');
  const more = await call(chen.token, `/api/search?q=${q('草莓')}&only=messages&before=${r.body.nextBefore}`);
  assert.equal(more.status, 200); assert.equal(more.body.cards.length, 0, 'only=messages 不回卡片');
  assert.equal(new Set([...r.body.messages, ...more.body.messages].map(m => m.messageId)).size, 25, '訊息兩頁加起來 25 則、沒重複沒漏'); assert.equal(more.body.messagesMore, false, '看完了');
  const moreCards = await call(chen.token, `/api/search?q=${q('草莓')}&only=cards&cardOffset=20`);
  assert.equal(moreCards.body.cards.length, 5, '卡片第二頁剩 5 張'); assert.equal(moreCards.body.cardsMore, false);
  assert.equal((await call(chen.token, `/api/cards?q=${q('草莓')}&limit=100`)).body.items.length, 25, '直接查卡片也不再卡 20 筆');
  assert.equal((await call(chen.token, `/api/cards?q=${q('草')}`)).status, 400, '卡片搜尋至少 2 字');
  assert.equal((await call(chen.token, `/api/search?q=${q('草')}`)).status, 400, '合併搜尋至少 2 字');
  for (let i = 3; i <= 10; i++) assert.equal((await call(chen.token, `/api/search?q=${q('草莓')}`)).status, 200, `第 ${i} 次還可以（前面已用 2 次；不到 2 字的不算）`);
  r = await call(chen.token, `/api/search?q=${q('草莓')}`);
  assert.equal(r.status, 429, '第 11 次擋下'); assert.equal(r.body.error.code, 'SEARCH_LIMIT');
  assert.match(r.body.error.message, /每人每分鐘最多 10 次，請 \d+ 秒後再試/);
  assert.equal((await call(chen.token, `/api/cards?q=${q('草莓')}`)).status, 429, '直接查卡片也擋');
  assert.equal((await call(boss.token, `/api/search?q=${q('草莓')}`)).status, 200, '別人不受影響');
  assert.equal((await call(chen.token, '/api/cards?limit=5')).status, 200, '一般卡片列表（沒有關鍵字）不受影響');

  // UX 退回的重現：AI 的 Token 直接打 /api/search/messages，1 分鐘內第 11 次要 429；
  // 而且雲端有好幾份程式：兩份 app 共用同一個資料庫輪流接，也要算在一起
  const uxAi = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'UX', role: 'UX', name: '體驗助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const uxTok = (await testToken(db, uxAi.participantId));
  const app2 = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000', teamCacheMs: '0' } });
  const via = async (which, path) => { const rr = await which(new Request('http://localhost' + path, { headers: { Authorization: `Bearer ${uxTok}` } }), 'http://localhost'); return { status: rr.status, body: await rr.json().catch(() => ({})) }; };
  for (let i = 1; i <= 10; i++) assert.equal((await via(i % 2 ? app : app2, `/api/search/messages?q=${q('草莓')}`)).status, 200, `AI 第 ${i} 次可以`);
  r = await via(app2, `/api/search/messages?q=${q('草莓')}`);
  assert.equal(r.status, 429, 'AI 第 11 次擋下（修正前兩份程式各算各的、又是 20 次才擋）');
  assert.equal(r.body.error.code, 'SEARCH_LIMIT');

  // 專案卡號：純數字命中排在較新的文字結果前，分頁與專案隔離照常。
  const finder = (await call(null, '/api/join', 'POST', { name: '數字搜尋測試員', role: 'PG' })).body;
  await call(boss.token, '/api/participants/' + finder.participant.participantId + '/projects', 'PUT', { projects: ['預設專案', '第二專案'] });
  const addCard = async (project, title, next = '') => {
    const created = await call(boss.token, '/api/cards', 'POST', { requestId: 'numeric-' + (++n), project, title, next });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body;
  };
  const first = await addCard('第二專案', '交付摘要');
  await addCard('第二專案', '版本驗證', '等第 1 版');
  const mention = await addCard('預設專案', '新版摘要', '核對 12 的執行結果');
  const here = '&project=' + q('第二專案'), main = '&project=' + q('預設專案');
  const find = p => call(finder.token, p);
  r = await find('/api/search?q=1' + here);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cards[0].cardId, first.cardId, '頂欄找到目前專案的單位數卡號');
  assert.deepEqual(r.body.messages, [], '單位數卡號不觸發訊息搜尋');
  r = await find('/api/cards?q=1&status=open&limit=1' + here);
  assert.equal(r.body.items[0].cardId, first.cardId, '記憶體排序也先列精準卡號');
  r = await find('/api/cards?q=12&limit=1' + main);
  assert.equal(r.body.items[0].title, '草莓任務 12', 'SQL 排序將精準卡號放在較新的文字前');
  assert.equal(r.body.hasMore, true);
  assert.equal((await find('/api/cards?q=12&limit=1&offset=1' + main)).body.items[0].cardId, mention.cardId);
  assert.equal((await find('/api/search?q=12')).body.cards[0].cardId, mention.cardId, '總覽仍照文字命中時間排序');
  assert.ok((await find('/api/search?q=' + q('草莓') + here)).body.cards.some(c => c.project === '預設專案'), '一般文字搜尋仍搜尋所有可見專案');
  assert.ok(first.legacyId, '測試卡有舊卡號');
  const exactIdMention = await addCard(first.project, '引用 ' + first.cardId.toLowerCase() + ' 和 ' + first.legacyId.toLowerCase());
  const idFinder = (await call(null, '/api/join', 'POST', { name: '完整卡號測試員', role: 'PG' })).body;
  await call(boss.token, '/api/participants/' + idFinder.participant.participantId + '/projects', 'PUT', { projects: ['第二專案'] });
  const findId = p => call(idFinder.token, p);
  // PLAT-723：搜尋含已封存的卡；完整卡號一定找到；沒結案的排前面；一般卡片列表預設仍不含已封存
  const oldCard = await addCard('第二專案', '歸檔舊單 723');
  const liveCard = await addCard('第二專案', '進行中單 723');
  let closed = await call(boss.token, '/api/cards/' + encodeURIComponent(oldCard.cardId), 'PATCH', { status: '已完成', statusReason: '測試結案' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  closed = await call(boss.token, '/api/cards/' + encodeURIComponent(oldCard.cardId), 'PATCH', { status: '已封存', statusReason: '測試封存' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await call(boss.token, '/api/cards/' + encodeURIComponent(oldCard.cardId))).body.status, '已封存', '測試卡確實已封存');
  const archived = (await findId('/api/search?q=' + q(oldCard.cardId))).body.cards;
  assert.equal(archived[0]?.cardId, oldCard.cardId, '完整卡號找得到已封存的卡');
  const byText = (await findId('/api/search?q=' + q('單 723'))).body.cards.map(c => c.cardId);
  assert.deepEqual(byText.slice(0, 2), [liveCard.cardId, oldCard.cardId], '文字搜尋含封存卡，沒結案的排前面');
  assert.ok(!(await findId('/api/cards?q=' + q('單 723'))).body.items.some(c => c.cardId === oldCard.cardId), '一般卡片列表預設不含已封存');
  for (const cardKey of [first.cardId, first.legacyId]) {
    const keyword = q(cardKey.toLowerCase());
    const top = (await findId('/api/search?q=' + keyword)).body.cards;
    assert.equal(top[0].cardId, first.cardId, '頂欄完整卡號優先：' + cardKey);
    assert.ok(top.some(c => c.cardId === exactIdMention.cardId), '仍保留文字命中');
    const open = (await findId('/api/cards?q=' + keyword + '&status=open&limit=1' + here)).body.items;
    assert.equal(open[0].cardId, first.cardId, '記憶體排序完整卡號優先：' + cardKey);
    const second = (await findId('/api/cards?q=' + keyword + '&limit=1&offset=1')).body.items;
    assert.equal(second[0].cardId, exactIdMention.cardId, 'SQL 先排序完整卡號再分頁');
  }
  r = await call(huang.token, '/api/search?q=12' + main);
  assert.equal(r.status, 200);
  assert.ok(r.body.cards.every(c => c.project === '第二專案'), '指定別人的專案也不能看到該專案的卡');
  console.log('search-test：全部通過');
} catch (e) {
  console.error('search-test 失敗：', e.message, (e.stack.split('\n').find(l => l.includes('search-test.js')) || '').trim());
  process.exitCode = 1;
} finally {
  await db.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
