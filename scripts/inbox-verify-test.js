// 重現測試（真的瀏覽器）：收件匣「等你驗收」按「驗收通過」後留在原位、該列原地淡出、數字立刻更新
// 修正前：按下去整頁直接重畫，該列沒有淡出（畫面跳到最上面，要重找下一張）
// 需要本機有 Chrome 或 Edge（用無頭模式＋DevTools 協定，不裝套件）；找不到就略過
// 用法：node scripts/inbox-verify-test.js
import { removeFixture, stopBrowsers } from './test-process.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { testToken } from './test-token.js';
import { findBrowser, startServer, openChrome } from './browser-kit.js';
import { peekTestDb } from './test-db.js';

if (!findBrowser()) { console.log('inbox-verify-test：略過（找不到 Chrome／Edge）'); process.exit(0); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-inbox-'));
const kids = [];
let BASE = '';
const until = async (fn, ms = 15000, label = '') => { const end = Date.now() + ms; for (;;) { try { const v = await fn(); if (v) return v; } catch {} if (Date.now() > end) throw new Error('等太久：' + label); await sleep(150); } };
const call = async (t, p, m = 'GET', b) => { const r = await fetch(BASE + p, { method: m, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

let ws;
try {
  BASE = await startServer(kids, path.join(dir, 'data'));

  // 12 張待驗收讓受測列保持在捲動區中段，另有 3 則問題和 20 則通知。
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const L = boss.participant.participantId;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const sdb = await peekTestDb(path.join(dir, 'data', 'switch.db'));
  const aiTok = await testToken(sdb, ai.participantId); await sdb.close();
  for (let i = 1; i <= 12; i++) {
    const c = (await call(aiTok, '/api/cards', 'POST', { requestId: 'v' + i, project: '預設專案', title: `第 ${i} 張等驗收`, ownerId: ai.participantId, status: '進行中' })).body;
    assert.equal((await call(aiTok, `/api/cards/${c.cardId}`, 'PATCH', { status: '待確認', waitForId: L, version: c.version })).status, 200);
  }
  for (let i = 1; i <= 3; i++) await call(aiTok, '/api/messages', 'POST', { requestId: 'a' + i, project: '預設專案', text: `第 ${i} 個要你回覆的問題`, recipientIds: [L] });
  for (let i = 1; i <= 20; i++) await call(aiTok, '/api/messages', 'POST', { requestId: 'n' + i, project: '預設專案', text: `[通知] 第 ${i} 則進度`, recipientIds: [L], replyFrom: [] });

  // 無頭瀏覽器
  const target = await openChrome(kids, path.join(dir, 'chrome'), 1400, 700);
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let seq = 0; const wait = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } };
  const cdp = (method, params = {}) => new Promise(r => { const id = ++seq; wait.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const js = async expr => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'JS 錯誤'); return r.result?.result?.value; };

  await cdp('Page.navigate', { url: BASE + '/' });
  await until(() => js('document.readyState === "complete"'), 15000, '首頁');
  await js(`localStorage.setItem('aigile-switch-token', ${JSON.stringify(boss.token)}); true`);
  // 電腦與手機各按一次（手機用裝置模擬：390×844）
  const check = { ok: (v, m) => assert.ok(v, label + '：' + m), equal: (a, b, m) => assert.equal(a, b, label + '：' + m) };
  let label = '';
  async function scenario(name, n0) {
    label = name;
    await cdp('Page.navigate', { url: BASE + '/p/main/inbox' });
    await until(() => js(`document.querySelectorAll('[data-ver-ok]').length === ${n0} && document.querySelectorAll('[data-response-item^="message:"]').length === 3 && !!document.querySelector('[data-inbox-notices]')`), 20000, '待處理事項與通知入口都載入');
    await js("document.querySelector('[data-inbox-notices]').click(); true");
    await until(() => js("document.querySelectorAll('[data-inbox-notice-dialog] .fyi-row').length >= 20"), 10000, '通知視窗列出未讀');
    await js("document.querySelector('[data-inbox-notice-dialog] .modal-x').click(); true");
    await sleep(800);

    // 捲到第 5 張附近，記下位置與數字，按「驗收通過」
    const before = await js(`(async () => {
      const pw = document.querySelector('#page-work');
      const rows = [...document.querySelectorAll('[data-ver-row]')], row = rows[4], next = rows[5];
      pw.scrollTop += row.getBoundingClientRect().top - 250;
      await new Promise(r => setTimeout(r, 200));
      window.__seen = [];
      new MutationObserver(() => { if (row.classList.contains('fading')) window.__seen.push('fading'); })
        .observe(row, { attributes: true, attributeFilter: ['class'] });
      window.__tops = []; pw.addEventListener('scroll', () => window.__tops.push(pw.scrollTop), { passive: true });
      return { id: row.dataset.verRow, nextId: next.dataset.verRow, asks: document.querySelectorAll('[data-response-item^="message:"]').length, top: pw.scrollTop, title: document.title, rowY: Math.round(row.getBoundingClientRect().top) };
    })()`);
    check.ok(before.top > 100, '測試前要先捲下去（頁面要夠長）：' + before.top);
    await js(`document.querySelector('[data-ver-ok="${before.id}"]').click(); true`);
    await until(() => js(`!document.querySelector('[data-ver-row="${before.id}"]')`), 10000, '該列移走');
    await sleep(1500); // 背景更新（loadTeam）跑完
    const after = await js(`({ top: document.querySelector('#page-work').scrollTop, title: document.title, n: document.querySelectorAll('[data-ver-ok]').length,
      asks: document.querySelectorAll('[data-response-item^="message:"]').length,
      nextY: Math.round(document.querySelector('[data-ver-row="' + ${JSON.stringify(before.nextId)} + '"]')?.getBoundingClientRect().top ?? -1), seen: window.__seen.length, tops: window.__tops })`);

    check.ok(after.seen > 0, '該列要先原地淡出再移走（修正前直接重畫，沒有淡出）');
    check.ok(Math.abs(after.top - before.top) <= 2, `留在原本的捲動位置：前 ${before.top}、後 ${after.top}（中途 ${after.tops.join(',')}）`);
    check.ok(after.tops.every(t => t > 100), '中途也不能跳到最上面：' + after.tops.join(','));
    check.equal(after.n, n0 - 1, '少一張');
    check.equal(after.asks, before.asks, '驗收完，這張卡的通知不能冒到上面「要你回覆」把整頁往下推（修正前會多一則）');
    check.ok(Math.abs(after.nextY - before.rowY) <= 4, `下一張補到原位置：${before.rowY} → ${after.nextY}`);
    const num = t => Number((/^\((\d+)\)/.exec(t) || [])[1] || 0);
    check.equal(num(after.title), num(before.title) - 1, `分頁標題數字立刻少 1：${before.title} → ${after.title}`);
  }
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await scenario('電腦', 12);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await scenario('手機', 11);
  // 英文介面：重畫後才把中文換成英文，高度一變，瀏覽器的自動捲動補償會把畫面推走（修正前跳 100 多 px）
  await js("localStorage.setItem('aigile-lang', 'en'); true");
  await scenario('英文手機', 10);

  const returnCard = (await call(aiTok, '/api/cards', 'POST', { requestId: 'return-file', project: '預設專案', title: '附件退回測試', ownerId: ai.participantId, status: '進行中' })).body;
  const handover = await call(aiTok, '/api/cards/' + returnCard.cardId + '/handover', 'POST', {
    toId: L, progress: '已實作', nextStep: '請驗收',
  });
  assert.equal(handover.status, 200, JSON.stringify(handover.body));
  await cdp('Page.navigate', { url: BASE + '/p/main/inbox' });
  const selector = '[data-ver-no="' + returnCard.cardId + '"]';
  await until(() => js('!!document.querySelector(' + JSON.stringify(selector) + ')'), 20000, '退回按鈕');
  await js("Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-TW' }); document.querySelector(" + JSON.stringify(selector) + ").click(); true");
  // 退回改用共用附件格（📎／貼上、縮圖）；不用勾聲明
  assert.match(await js("document.querySelector('label[for=rj-input]').textContent.trim()"), /^Reason \(required/);
  assert.ok(await js("document.querySelector('.confirm-root [data-att-pick]').getBoundingClientRect().right <= innerWidth"), '手機 📎 留在畫面內');
  const choose = (name, contents) => js(`(() => {
    const originalClick = HTMLInputElement.prototype.click;
    let selected = false;
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') return originalClick.call(this);
      const data = new DataTransfer();
      data.items.add(new File([${JSON.stringify(contents)}], ${JSON.stringify(name)}));
      this.files = data.files;
      this.dispatchEvent(new Event('change', { bubbles: true }));
      selected = true;
    };
    try {
      document.querySelector('.confirm-root [data-att-pick]').click();
      return selected;
    } finally {
      HTMLInputElement.prototype.click = originalClick;
    }
  })()`).then(selected => assert.ok(selected, '附件按鈕開啟檔案選擇器'));
  await choose('broken.png', 'not a PNG');
  await js(`(() => {
    const input = document.querySelector('#rj-input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '請參考附件');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  assert.equal(await js("document.querySelector('[data-rj=\"1\"]').disabled"), false, '有附件不用勾聲明就能退回');
  assert.equal(await js("!!document.querySelector('.confirm-root [data-att-declare]')"), false);
  await js("document.querySelector('[data-rj=\"1\"]').click(); true");
  await until(() => js("document.querySelector('#rj-err')?.textContent.trim().startsWith('broken.png:')"), 10000, '上傳失敗提示包含檔名');
  assert.equal(await js("document.querySelector('#rj-input').value"), '請參考附件');
  await js("document.querySelector('.confirm-root .up-rm').click(); true");
  await choose('review.txt', 'Synthetic review attachment');
  await js("document.querySelector('[data-rj=\"1\"]').click(); true");
  await until(() => js("!document.querySelector('#rj-input')"), 10000, '附檔退回成功');
  const returned = (await call(boss.token, '/api/cards/' + returnCard.cardId)).body;
  assert.equal(returned.status, '進行中');
  assert.equal(returned.owner.participantId, ai.participantId);


  console.log('inbox-verify-test：全部通過');
} catch (e) {
  console.error('inbox-verify-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await stopBrowsers(ws, kids);
  await removeFixture(dir);
}
