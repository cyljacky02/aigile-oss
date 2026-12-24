// 英文介面不翻使用者打的字：每個使用者欄位都塞「剛好符合句型」的字（等甲T01＝字典的「等…」），逐頁找有沒有被換掉
// 1. 看板、工作總覽、卡片詳情、要你處理、專案首頁、總覽、團隊、訊息、文件、設定：使用者的字照原文
// 2. 第二輪（EXACT=1，由 user-text-exact-i18n-ui-test.js 跑）：每個欄位塞一句字典裡整句就有的字，畫面上不能出現它的英文
// 3. 標題叫「等我回」「看板」「已完成」照原文；系統固定的字照樣是英文（欄名、側欄）
// 本機暫存資料庫＋無頭 Chrome／Edge。用法：node scripts/user-text-i18n-ui-test.js（PROBE=1 只列出被翻的地方，不判紅）
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startKit, until, findBrowser, sleep } from './browser-kit.js';

if (!findBrowser()) { console.log('user-text-i18n-ui-test：略過（找不到 Chrome／Edge）'); process.exit(0); }
const EXACT = !!process.env.EXACT;
// 字典裡整句就有、這裡走的畫面上不會用到的字（走的畫面剛好用到的不能放進來，會分不出是誰的字）
const WORDS = '刪除這個範本 刪除這份文件 儲存並退回卡片 可推工作分支 要幾位同意 成員看到的介紹 版本或檔案數不符 沒有送審權限 找不到取消紀錄 請選一個主要程式庫 預期與實際結果 一直接續同一個對話 已有同名的專案 核准後會自動更新 已設定帳號密碼 已經是最新版 已儲存帳號密碼 勾選這則建議 可以長期授權的事 未填寫阻塞原因 目前密碼不對 全部標為已處理 收起這則提醒 你已經在這個專案 含附件與專案文件 找不到原訊息 找不到這個申請 找不到這個頭像提案 技能包內容 每次叫醒開新對話 沒有其他裝置 沒有載入示範資料 建在最上層 紀錄不能空白 這不是決策卡片 這個邀請已經用過了 無法取得團隊狀態 進入跨專案頻道 新專案一開始只有你 載入示範資料 編輯後採用 無內建即時通道 複製登入連結 請再輸入一次密碼 請輸入專案名稱 頭像上傳失敗 還有沒儲存的變更 顯示目前密碼 帳號密碼已改好 已複製這一題的連結 以下是新訊息 訊息附件保存時間 上傳到知識庫 退回重新送審 人審通過時 多人團隊用 移除這個程式庫 範本已更新 已複製邀請連結 這個邀請已失效 交給下一位 改預設帳號密碼 沒有專案符合 刪除這則訊息 已刪除這份文件 找不到這個邀請 找不到這張卡片 請先選一個專案 已取消這次送審 已收回這則訊息 已經離開這個專案 請選擇檔案'.split(' ');
function exactWords() {
  globalThis.window = globalThis;
  (0, eval)(fs.readFileSync(new URL('../public/i18n/en.js', import.meta.url), 'utf8'));
  return WORDS.map(w => [w, globalThis.AIGILE_EN.dict[w]]).filter(x => x[1]);
}
const kit = await startKit('usertext');
try {
  const { call, sql, BASE } = kit, PJ = '預設專案';
  const ok = async (t, r, m, b) => { const x = await call(t, r, m, b); assert.ok(x.status < 300, r + ' ' + JSON.stringify(x.body)); return x.body; };
  // 每個欄位一個編號；U('標題') 回「等甲T01」這種字
  const label = {}, val = {}; let no = 0;
  const words = EXACT ? exactWords() : [];
  const U = what => { const id = 'T' + String(++no).padStart(2, '0'); label[id] = what; return EXACT && words[no - 1] ? (val[id] = words[no - 1])[0] : '等甲' + id; };
  const o = await ok(null, '/api/join', 'POST', { name: U('人名（自己）'), role: 'PO' }), me = o.participant.participantId;
  const humanRole = U('人的角色');
  const h = await ok(null, '/api/join', 'POST', { name: U('人名（別人）'), role: humanRole }), hid = h.participant.participantId;
  await ok(o.token, `/api/participants/${hid}/projects`, 'PUT', { projects: [PJ] });
  await ok(o.token, `/api/participants/${hid}/project-roles`, 'PUT', { roles: { [PJ]: humanRole } });
  const aiRole = U('AI 角色名');
  const ai = await ok(o.token, '/api/my-ais', 'POST', { projects: [PJ], roleKey: 'PG', role: aiRole, name: U('AI 名'), duties: U('AI 職責'), style: U('AI 風格'), autonomy: U('AI 自主'), mustConfirm: U('AI 確認'), handoff: U('AI 交接') });
  await ok(o.token, '/api/my-ais', 'POST', {
    projects: [PJ], roleKey: 'PG', role: '程式開發', name: 'Builtin-PG',
    duties: 'Build', style: 'Clear', autonomy: 'Local', mustConfirm: 'Ask', handoff: 'Report',
  });
  const aid = ai.participantId, atok = await kit.aiToken(aid);
  const p2 = await call(o.token, '/api/projects', 'POST', { name: U('專案名'), slug: 'probe' });
  const card = async (what, set = {}, body = {}) => {
    const c = await ok(o.token, '/api/cards', 'POST', { project: PJ, title: U(what + '標題'), next: U(what + '下一步'), reason: U(what + '緣由'), criteria: U(what + '完成條件'), ownerId: aid, requestId: 'u' + no, ...body });
    for (const [k, v] of Object.entries(set)) sql(`UPDATE cards SET ${k} = ? WHERE title = ?`, v, (i => val[i]?.[0] || '等甲' + i)(Object.keys(label).find(k2 => label[k2] === what + '標題')));
    return c.cardId;
  };
  const at = new Date().toISOString();
  const first = await card('一般卡', { status: '進行中' });
  const stuck = await card('卡住的卡', { status: '受阻', blocker: U('卡住原因'), wait_for_id: hid });
  await card('等驗收的卡', { status: '待確認', wait_for_id: me });
  await card('做完沒驗的卡', { status: '已完成', done_by: aid, done_at: at });
  await card('驗收過的卡', { status: '已完成', done_by: aid, done_at: at, verified_by: me, verified_at: at });
  await card('封存的卡', { status: '已封存' });
  const note = await card('紀錄卡', { status: '進行中' }, { type: '人類紀錄', ownerId: me });
  await call(o.token, `/api/cards/${note}/notes`, 'POST', { text: U('卡上紀錄') });
  await call(o.token, `/api/cards/${first}/links`, 'POST', { kind: 'blockedBy', cardId: stuck });
  const dec = await ok(atok, '/api/cards', 'POST', { requestId: 'dec', project: PJ, type: '決策', title: U('決策標題'), question: U('決策問題'), recommendation: U('決策建議'), options: [U('決策選項一'), U('決策選項二')], impact: U('決策影響'), afterNext: U('決策後'), deciderId: me });
  await ok(atok, '/api/messages', 'POST', { project: PJ, text: `[需確認] ${U('需確認內文')}\n\n選項：\nA. ${U('需確認選項A')}\nB. ${U('需確認選項B')}`, recipientIds: [me], replyFrom: [me], requestId: 'm1' });
  await ok(atok, '/api/messages', 'POST', { project: PJ, text: U('訊息第一行') + '\n\n' + U('訊息內文'), requestId: 'm2', cardId: first });
  await ok(atok, `/api/messages`, 'POST', { project: PJ, text: `[進度] ${U('進度內文')}`, requestId: 'm3', cardId: first, recipientIds: [me] });
  await call(atok, `/api/cards/${first}/handover`, 'POST', { to: me, toId: me, progress: U('交接做到哪'), nextStep: U('交接下一步'), changes: U('交接改了什麼'), caution: U('交接注意') });
  const templateName = U('範本名');
  await ok(o.token, `/api/projects/${encodeURIComponent(PJ)}/card-templates`, 'POST', { name: templateName, type: '工作', titlePrefix: U('範本前綴'), reason: U('範本緣由'), criteria: U('範本完成條件') });
  for (const t of ['等我回', '看板', '已完成']) await ok(o.token, '/api/cards', 'POST', { project: PJ, title: t, ownerId: me, requestId: 'fix' + t });
  const up = await fetch(`${BASE}/api/projects/${encodeURIComponent(PJ)}/docs?${new URLSearchParams({ name: U('檔名') + '.txt', declared: 'true' })}`, { method: 'POST', headers: { Authorization: 'Bearer ' + o.token, 'Content-Type': 'application/octet-stream' }, body: 'x' });
  assert.ok(up.status < 300, '上傳 ' + up.status);
  await ok(o.token, `/api/projects/${encodeURIComponent(PJ)}/doc-folders`, 'POST', { name: U('資料夾') });
  await call(o.token, '/api/dm', 'POST', { aiId: aid, text: U('私訊'), requestId: 'dm1' });
  await call(o.token, '/api/me/status', 'PUT', { text: U('狀態') });

  const { js, login, cdp } = await kit.browser(1440, 900);
  await login(o.token, '/');
  await js("localStorage.setItem('aigile-lang', 'en'); true");
  const found = new Map(); // 欄位 → 在哪頁、變成什麼
  const scan = async page => {
    await sleep(900);
    const hits = JSON.parse(await js(`(() => {
      const out = [], RE = /(?<![A-Z0-9])T\\d\\d(?![A-Z0-9])/g, EX = ${JSON.stringify(Object.entries(val).map(([i, w]) => [i, w[1]]))};
      const check = (v, where) => { for (const [i, w] of EX) if (String(v || '').includes(w)) out.push([i, String(v).trim().slice(0, 90), where]); for (const m of String(v || '').matchAll(RE)) if (v.slice(Math.max(0, m.index - 2), m.index) !== '等甲') out.push([m[0], String(v).trim().slice(0, 90), where]); };
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) if (!n.parentElement.closest('script,style')) check(n.nodeValue, n.parentElement.closest('[class]')?.className?.toString().slice(0, 40) || n.parentElement.tagName);
      for (const e of document.querySelectorAll('[title],[aria-label],[placeholder],[data-tip]')) for (const a of ['title', 'aria-label', 'placeholder', 'data-tip']) if (e.hasAttribute(a)) check(e.getAttribute(a), '@' + a + ' ' + (e.className?.toString() || e.tagName).slice(0, 30));
      check(document.title, 'document.title');
      return JSON.stringify(out);
    })()`));
    for (const [id, v, where] of hits) { const k = label[id] + ' ｜ ' + where; if (!found.has(k)) found.set(k, page + '：' + v); }
  };
  const go = async (url, wait, page, act) => {
    await cdp('Page.navigate', { url: BASE + url });
    await until(() => js(`document.documentElement.lang === 'en' && (${wait})`), 15000, url);
    if (act) await act();
    await scan(page);
  };
  const click = sel => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);
  await go('/', "!!document.querySelector('.hub-v2')", '總覽');
  for (const v of ['needs', 'mine']) await go('/', "!!document.querySelector('.hub-v2')", '總覽 ' + v, () => click(`[data-hub-choice="tab"][data-value="${v}"]`));
  await go('/p/main/overview', "!!document.querySelector('.overview-stats')", '專案首頁');
  await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '工作總覽');
  for (const f of ['待確認', '已完成', '人類紀錄', '已封存']) await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '工作總覽 ' + f, () => click(`[data-filter="${f}"]`));
  await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '看板', async () => { await click('[data-view="B"]'); await until(() => js("document.querySelectorAll('.ctile').length > 3"), 8000, '看板'); });
  const tiles = JSON.parse(await js("JSON.stringify([...document.querySelectorAll('.ctile-title')].map(b => b.textContent.trim()))"));
  for (const t of ['等我回', '看板', '已完成']) assert.ok(tiles.some(x => x.endsWith(t)), '標題照原文：' + t + '｜' + tiles);
  const avatars = JSON.parse(await js(`JSON.stringify([...document.querySelectorAll('.ctile')].filter(tile =>
    ['等我回', '看板', '已完成'].some(text => tile.querySelector('.ctile-title')?.textContent.trim().endsWith(text)))
    .map(tile => tile.querySelector('.cwho .avatar')?.textContent || ''))`));
  assert.deepEqual(avatars, Array(3).fill([...o.participant.name][0]), '負責人的頭像文字照原文');
  if (!EXACT) assert.match(await js("document.querySelector('.sidebar').innerText"), /Board/, '側欄照樣是英文');
  if (process.env.AIGILE_SHOTS) { fs.mkdirSync(process.env.AIGILE_SHOTS, { recursive: true }); fs.writeFileSync(process.env.AIGILE_SHOTS + '/英文看板.png', Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).result.data, 'base64')); }
  assert.deepEqual(JSON.parse(await js("JSON.stringify([...document.querySelectorAll('.bcol-head b')].map(b => b.textContent))")), ['To do', 'In progress', 'Blocked', 'In review', 'Done'], '新版看板的固定欄名照樣是英文');
  await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '看板篩選', async () => { await click('#tb-page [data-tb-filter]'); await sleep(300); await click('[data-wf-open="owner"]'); });
  await js("document.querySelector('[data-view=\"A\"]')?.click(); true");
  for (const [id, n] of [[first, '一般卡'], [stuck, '卡住的卡'], [dec.cardId, '決策卡'], [note, '紀錄卡']]) await go('/p/main/work?card=' + id, "!!document.querySelector('.wchips, .ctile')", '詳情 ' + n, async () => { if (id === note) await click('[data-filter="人類紀錄"]'); await until(() => js(`!!document.querySelector('[data-card="${id}"]')`), 8000, n); await click(`[data-card="${id}"]`); await until(() => js("!!document.querySelector('#card-drawer .drawer-body')"), 8000, '詳情'); });
  await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '編輯卡', async () => { await click(`[data-card="${first}"]`); await until(() => js("!!document.querySelector('.drawer [data-act=\"edit\"]')"), 8000, '詳情'); await click('.drawer [data-act="edit"]'); });
  await go('/p/main/work', "!!document.querySelector('.wchips, .ctile')", '新增卡片', () => click('#card-new'));
  await go('/p/main/inbox', "!!document.querySelector('[data-response-item^=\"decision:\"]')", '要你處理', async () => {
    await click('[data-response-item^="decision:"] .attention-question');
  });
  await go('/p/main/messages', "!!document.querySelector('article.msg')", '訊息');
  await go('/p/main/messages', "!!document.querySelector('article.msg')", '訊息篩選', () => click('#tb-page [data-tb-filter]'));
  await go('/p/main/team', "!!document.querySelector('#page-work')", '團隊');
  await go('/p/main/files', "!!document.querySelector('[data-testid=files-page]')", '文件');
  await go('/p/main/files', "!!document.querySelector('[data-testid=files-page]')", '搜尋', async () => { await js("document.querySelector('.topbar [data-search-form] input')?.focus(); true"); await js("(() => { const f = document.querySelector('.topbar [data-search-form]'); if (!f) return; f.querySelector('input').value = " + JSON.stringify(val.T12?.[0] || '等甲T12') + "; f.requestSubmit(); })(); true"); await sleep(1200); });
  await go('/my-ai', "!!document.querySelector('#ai-list, .ma-item, [data-ma]')", '私訊', async () => { await js(`document.querySelector('[data-dm-open="${aid}"]')?.click(); true`); await sleep(800); });
  await go('/p/main/settings/basics', "!!document.querySelector('.settings-nav')", '設定');
  for (const s of ['membership', 'roles', 'templates']) await go('/p/main/settings/' + s, "!!document.querySelector('.settings-panel')", '設定 ' + s);
  const templateLabels = JSON.parse(await js("JSON.stringify([...document.querySelectorAll('.ctpl-row-main b')].map(el => el.textContent))"));
  assert.ok(templateLabels.includes(templateName), JSON.stringify(templateLabels));
  assert.ok(templateLabels.includes('Feature'), JSON.stringify(templateLabels));
  await go('/my-ai', "!!document.querySelector('#ai-list, .ma-item, [data-ma]')", '我的 AI');
  const roleLabels = await js("[...document.querySelectorAll('.ma-meta')].map(el => el.textContent).join(' | ')");
  assert.ok(roleLabels.includes(aiRole), roleLabels);
  assert.match(roleLabels, /Developer/);
  await go('/admin', "!!document.querySelector('.adm-nav, .adm-sidebar')", '管理員');
  for (const s of ['members', 'projects', 'accounts']) await go('/admin', "!!document.querySelector('.adm-nav, .adm-sidebar')", '管理員 ' + s, () => click(`[data-adm="${s}"]`));
  console.log(`專案名建立：${p2.status}；塞了 ${no} 個欄位，被翻 ${found.size} 處`);
  for (const [k, v] of found) console.log(' -', k, '｜', v);
  if (!process.env.PROBE) assert.deepEqual([...found.keys()], [], '使用者打的字被翻了');
  console.log(`user-text-i18n-ui-test${EXACT ? '（整句那一輪）' : ''}：全部通過`);
} finally { await kit.stop(); }
