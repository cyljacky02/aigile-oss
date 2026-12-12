// 示範資料：第一次設定引導與管理頁「成員與權限 › 系統」一鍵載入、看完一鍵清掉
// 內容：兩個示範專案（主示範專案＋展示同名成員的第二專案）、示範成員（一位人類＋AI，含跨專案同名成員）、
//       多個程式庫、審查紀錄與程式比較、兩張等你批次驗收的卡、卡片附件示意圖、決策卡與說明頁新章節導覽
// 標記：建了什麼記在 app_settings 的 demo_data；訊息與卡片的 request_id 一律以 demo: 開頭
// 清除只刪這些（含它們的通知、收件人、卡片紀錄、審查紀錄、附件與專案設定）；示範專案裡如果有你們自己發的訊息或建的卡，專案保留、只刪示範的部分
// 內容是虛構的通用情境（活動報名網站），不含任何真實人名或客戶資料；示範成員不能登入（沒有密碼、登入碼已過期）
import * as cardState from './card-state.js';
export const DEMO_KEY = 'demo_data';
const TAG = 'demo:';
// 1x1 透明灰階 PNG 示意圖（不放真實專案圖片或外部檔案）
const SAMPLE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// 示範內容的文字：網頁是英文介面時（lang=en）用英文。協定標籤（[接單]、[需確認]、選項：、建議：）、卡片狀態與類型是 AI／程式在解析的值，兩種語言都照原文
const TEXT = {
  zh: {
    project: '示範：活動報名網站', project2: '示範：會員入口網站', loaded: n => `${n} 載入示範資料`, created: t => `建立卡片（類型：${t}）`,
    po: '示範產品負責人', dev: '示範開發助手', ux: '示範設計助手', devDuties: '寫程式、修問題、補測試', uxDuties: '畫面設計與手機版檢查',
    repos: [
      { name: '報名網站前端', url: 'https://github.com/example/event-web', branch: 'main', primary: true },
      { name: '報名表單 API', url: 'https://github.com/example/event-api', branch: 'main', primary: false },
    ],
    attachName: '活動頁版面示意圖.png',
    rvNote: '完成欄位驗證與成功提示畫面，補單元測試', rvComment: '必填檢查與錯誤訊息清楚，通過',
    rvNote2: '實作 .ics 行事曆匯出與時區測試', rvComment2: 'RFC 欄位與測試皆完整，通過',
    rvFile: 'src/signup.js', rvLines: ['@@ -1,4 +1,6 @@', '+export function validateSignup(data) {', '+  if (!data?.email) return { ok: false };', '+  return { ok: true };', '+}'],
    cards: [
      { title: '報名表單', criteria: '必填欄位檢查、送出後顯示成功畫面' },
      { title: '報名成功寄確認信', next: '補上活動地圖連結，再寄一封測試信', criteria: '報名成功一分鐘內收到信' },
      { title: '活動頁手機版排版', next: '等管理員驗收', criteria: '375 寬不用左右捲動、按鈕好按' },
      { title: '線上付款', blocker: '還在等金流商開測試帳號', next: '帳號下來後先串測試環境' },
      { title: '匯出報名名單', next: '要匯出成試算表，欄位待確認' },
      { title: '活動行事曆 .ics 匯出', next: '等管理員驗收（可於要你處理批次驗收）', criteria: '可匯入常見行事曆並含活動地點與時間' },
    ],
    portalCard: { title: '會員中心導覽調整', next: '補充常見問答連結' },
    dec: { title: '報名截止後要不要開放候補？', question: '報名截止後，額滿的人要不要可以登記候補？', recommendation: '開放候補：有人取消時依登記順序通知', options: ['開放候補', '不開放'],
      impact: '開放要多做一個候補名單與通知；不開放就直接顯示已額滿', afterNext: '決定後由示範開發助手接著做' },
    ref: c => `「${c.title}」`,
    msgs: (r, c) => [
      '這週先把報名成功的確認信做好，文案我晚點補。',
      `[接單] ${r(c.mail)} 報名成功寄確認信：我來做，先用純文字範本。`,
      `[進度] ${r(c.mail)}：寄信流程接好了，測試信已經寄到我自己的信箱。\n\n下一步：補上活動地圖連結。`,
      `[需確認] ${r(c.mail)}：確認信要不要附活動地圖？\n\n選項：\nA. 附地圖連結\nB. 不附，只寫地址\n建議：A`,
      '[回覆] A，附連結就好。',
      `[完成] ${r(c.mobile)} 活動頁手機版排版：375 寬檢查過，按鈕都放大並附上版面示意圖，請驗收。`,
      `[通知] ${r(c.dec)} 有一個決定等你：報名截止後要不要開放候補？（在「要你處理」）`,
      `[完成] ${r(c.ics)} 活動行事曆 .ics 匯出：已通過審查並完成測試，請與「活動頁手機版排版」一起在「要你處理」批次驗收。`,
      '[通知] 說明頁新章節導覽：已新增「知識庫」（/help/6）與「技能」（/help/7）兩章，可照步驟設定整理 AI 與角色技能。',
    ],
  },
  en: {
    project: 'Demo: event sign-up site', project2: 'Demo: member portal', loaded: n => `${n} loaded demo data`, created: t => `Card created (type: ${t})`,
    po: 'Demo-Product-Owner', dev: 'Demo-Dev-Assistant', ux: 'Demo-Design-Assistant', devDuties: 'Write code, fix bugs, add tests', uxDuties: 'Screen design and mobile checks',
    repos: [
      { name: 'Event web frontend', url: 'https://github.com/example/event-web', branch: 'main', primary: true },
      { name: 'Sign-up API', url: 'https://github.com/example/event-api', branch: 'main', primary: false },
    ],
    attachName: 'event-page-mockup.png',
    rvNote: 'Add field validation and success state with unit tests', rvComment: 'Validation rules and feedback look clear, approved',
    rvNote2: 'Implement .ics calendar export and timezone tests', rvComment2: 'Calendar fields and tests look good, approved',
    rvFile: 'src/signup.js', rvLines: ['@@ -1,4 +1,6 @@', '+export function validateSignup(data) {', '+  if (!data?.email) return { ok: false };', '+  return { ok: true };', '+}'],
    cards: [
      { title: 'Sign-up form', criteria: 'Required fields are checked; a success screen shows after submitting' },
      { title: 'Confirmation email after sign-up', next: 'Add the event map link, then send another test email', criteria: 'Email arrives within a minute of signing up' },
      { title: 'Mobile layout of the event page', next: 'Waiting for admin to verify', criteria: 'No sideways scrolling at 375px; buttons are easy to tap' },
      { title: 'Online payment', blocker: 'Still waiting for the payment provider to open a test account', next: 'Connect the test environment once the account is ready' },
      { title: 'Export the sign-up list', next: 'Export as a spreadsheet; columns to be confirmed' },
      { title: 'Calendar .ics invite export', next: 'Waiting for admin to verify (supports batch verification in inbox)', criteria: 'Imports cleanly into calendar apps with location and time' },
    ],
    portalCard: { title: 'Member portal navigation links', next: 'Add FAQ section link' },
    dec: { title: 'Open a waiting list after sign-up closes?', question: 'After sign-up closes, can people register for a waiting list when the event is full?', recommendation: 'Open a waiting list: notify people in order when someone cancels', options: ['Open a waiting list', 'No waiting list'],
      impact: 'A waiting list means one more list and notifications; without it the page just says "Full"', afterNext: 'Once decided, Demo-Dev-Assistant takes it from there' },
    ref: c => `"${c.title}"`,
    msgs: (r, c) => [
      "Let's get the sign-up confirmation email done this week. I'll send the wording later.",
      `[接單] ${r(c.mail)} Confirmation email after sign-up: I'll take it, starting with a plain-text template.`,
      `[進度] ${r(c.mail)}: the email flow is connected, and a test email reached my own inbox.\n\nNext: add the event map link.`,
      `[需確認] ${r(c.mail)}: should the confirmation email include the event map?\n\n選項：\nA. Include a map link\nB. No map, just the address\n建議：A`,
      '[回覆] A, a link is enough.',
      `[完成] ${r(c.mobile)} Mobile layout of the event page: checked at 375px, enlarged buttons, and attached mockup image. Please verify.`,
      `[通知] ${r(c.dec)} A decision is waiting for you: open a waiting list after sign-up closes? (see "Needs your attention")`,
      `[完成] ${r(c.ics)} Calendar .ics invite export: passed review and tests. Ready to batch-verify with "Mobile layout of the event page" in Needs your attention.`,
      '[通知] New Help chapters guide: check Knowledge base (/help/6) and Skills (/help/7) for step-by-step walkthroughs.',
    ],
  },
};

export function registerDemo({ route, db, ApiError, randId, nowIso, requireAdmin, requireHuman, newCode, newToken, docStorage = null, sha256 = null, afterChange }) {
  const adminOnly = async (ctx, me) => { requireHuman(me); await requireAdmin(ctx, me, '載入或清除示範資料'); };
  const loadMark = async () => { try { return JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', DEMO_KEY))?.value || 'null'); } catch { return null; } };
  const freeName = async base => { for (let i = 0; ; i++) { const n = i ? `${base}${i + 1}` : base; if (!(await db.get('SELECT 1 AS x FROM participants WHERE name = ?', n))) return n; } };

  route('GET', '/api/admin/demo', async ({ ctx, me }) => {
    await adminOnly(ctx, me);
    const m = await loadMark();
    return m ? { loaded: true, projectId: m.project, projectName: m.projectName, at: m.at } : { loaded: false };
  });

  route('POST', '/api/admin/demo', async ({ ctx, me, req }) => {
    await adminOnly(ctx, me);
    if (await loadMark()) throw new ApiError(409, 'DEMO_LOADED', '示範資料已經載入了；要重來請先清除');
    const now = Date.now(), iso = ms => new Date(now - ms).toISOString(), H = 3600_000, M = 60_000;
    const pj = randId('prj'), pj2 = randId('prj');
    let body = {}; try { body = await req.json(); } catch {}
    const T = TEXT[body?.lang === 'en' ? 'en' : 'zh']; // 網頁是英文介面就載英文示範
    let pname = T.project, pname2 = T.project2;
    if (await db.get('SELECT 1 AS x FROM projects WHERE name = ? AND archived = 0', pname)) pname += `（${new Date(now).toISOString().slice(5, 10)}）`;
    if (await db.get('SELECT 1 AS x FROM projects WHERE name = ? AND archived = 0', pname2)) pname2 += `（${new Date(now).toISOString().slice(5, 10)}）`;
    // 示範成員：人類（產品負責人）＋兩隻 AI（開發、設計），加上第二專案同名開發 AI（展示同名消歧）；都不能登入
    const person = async (kind, nameBase, role, roleKey, owner, duties, proj = pj, fixedName = null) => ({
      id: randId('p'), kind, name: fixedName || await freeName(nameBase), role, role_key: roleKey, owner_id: owner, code: await newCode(), duties, projects: proj,
    });
    const po = await person('human', T.po, 'PO', 'PO', null, '');
    const dev = await person('ai', T.dev, '程式開發', 'PG', po.id, T.devDuties);
    const ux = await person('ai', T.ux, '使用體驗', 'UX', po.id, T.uxDuties);
    const dev2 = await person('ai', T.dev, '程式開發', 'PG', po.id, T.devDuties, pj2, dev.name); // 跨專案同名，驗證短代碼顯示
    const people = [po, dev, ux, dev2];
    // 加入時間一定要是現在：管理員＝最早加入的人類，示範成員比你早就會變成管理員
    const joinedAt = new Date(now + 1000).toISOString();
    const stmts = [
      ['INSERT INTO projects (id, name, archived, created_by, created_at) VALUES (?,?,0,?,?)', [pj, pname, me.id, iso(6 * H)]],
      ['INSERT INTO project_events (project_id, at, actor_id, text) VALUES (?,?,?,?)', [pj, iso(6 * H), me.id, T.loaded(me.name)]],
      ['INSERT INTO projects (id, name, archived, created_by, created_at) VALUES (?,?,0,?,?)', [pj2, pname2, me.id, joinedAt]],
      ['INSERT INTO project_events (project_id, at, actor_id, text) VALUES (?,?,?,?)', [pj2, joinedAt, me.id, T.loaded(me.name)]],
    ];
    const slugUsed = await db.get("SELECT 1 AS x FROM app_settings WHERE key >= 'slug:' AND key < 'slug;' AND value = 'demo'");
    const codeUsed = await db.get("SELECT 1 AS x FROM app_settings WHERE key >= 'pcode:' AND key < 'pcode;' AND value = 'DEMO'");
    if (!slugUsed) stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?)', ['slug:' + pj, 'demo']]);
    if (!codeUsed) stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?)', ['pcode:' + pj, 'DEMO']]);
    // 多個程式庫與示範專案審查規則
    stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', ['repo:' + pj, JSON.stringify({ items: T.repos })]]);
    let rvAll = {}; try { rvAll = JSON.parse((await db.get("SELECT value FROM app_settings WHERE key = 'review'"))?.value || '{}') || {}; } catch {}
    rvAll[pj] = { cards: 'code', who: 'any', need: 1, differ: 'model', diffUpload: true };
    stmts.push(["INSERT INTO app_settings (key, value) VALUES ('review', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(rvAll)]]);

    for (const p of people) {
      stmts.push([`INSERT INTO participants (id, kind, name, role, role_key, code, owner_id, duties, token, token_expires_at, status, created_at, updated_at, projects)
        VALUES (?,?,?,?,?,?,?,?,?,1,'active',?,?,?)`, [p.id, p.kind, p.name, p.role, p.role_key, p.code, p.owner_id, p.duties, 'demo_' + newToken(), joinedAt, joinedAt, p.projects]]); // token_expires_at=1：AI 顯示「Token 已過期」；人類沒有密碼、沒有裝置，登入碼是沒人拿得到的亂數
    }
    // 你（管理員）加進示範專案，才看得到
    const mine = String((await db.get('SELECT projects FROM participants WHERE id = ?', me.id))?.projects || '').split(',').filter(Boolean);
    const addedMe = [!mine.includes(pj) && pj, !mine.includes(pj2) && pj2].filter(Boolean);
    if (addedMe.length) stmts.push(['UPDATE participants SET projects = ? WHERE id = ?', [[...mine, ...addedMe].join(','), me.id]]);

    // 卡片：不同狀態＋兩張等你批次驗收的卡＋一張等你決定的決策卡＋第二專案卡片
    let no = 0, no2 = 0;
    const cards = [];
    const card = (o) => { const c = { uid: randId('card'), project: pj, no: o.project === pj2 ? ++no2 : ++no, status: '待處理', owner: null, waitFor: null, next: '', blocker: '', criteria: '', type: '工作', at: iso(5 * H), up: iso(H), ...o }; cards.push(c); return c; };
    const signup = card({ ...T.cards[0], owner: dev.id, status: '已完成', next: '', at: iso(5 * H), up: iso(3 * H) });
    const mail = card({ ...T.cards[1], owner: dev.id, status: '進行中', up: iso(20 * M) });
    const mobile = card({ ...T.cards[2], owner: ux.id, status: '待確認', waitFor: me.id, up: iso(40 * M) });
    card({ ...T.cards[3], owner: dev.id, status: '受阻', up: iso(2 * H) });
    card({ ...T.cards[4], status: '待處理' });
    const ics = card({ ...T.cards[5], owner: dev.id, status: '待確認', waitFor: me.id, up: iso(30 * M) });
    const dec = card({ ...T.dec, type: '決策', status: '待確認', waitFor: me.id, up: iso(10 * M), proposer: dev.id });
    card({ ...T.portalCard, project: pj2, owner: dev2.id, status: '進行中', up: iso(25 * M) });
    for (const c of cards) {
      const finished = c.status === '已完成' || (c.status === '待確認' && c.type !== '決策');
      stmts.push(cardState.insert({
        uid: c.uid, type: c.type, title: c.title, owner_id: c.owner, status: c.status, next: c.next, blocker: c.blocker, wait_for_id: c.waitFor,
        criteria: c.criteria, created_by: po.id, request_id: TAG + c.uid, done_by: finished ? c.owner : null, done_at: finished ? c.up : null,
        decider_id: c.type === '決策' ? me.id : null, proposer_id: c.proposer || null, question: c.question || '', recommendation: c.recommendation || '',
        options: c.options ? JSON.stringify(c.options) : '', impact: c.impact || '', after_next: c.afterNext || '', project: c.project, proj_no: c.no,
        created_at: c.at, updated_at: c.up,
      }));
      stmts.push([`INSERT INTO card_log (card_seq, at, by_id, via, text) SELECT seq, ?, ?, 'API', ? FROM cards WHERE uid = ?`, [c.at, po.id, T.created(c.type), c.uid]]);
    }
    stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CASE WHEN CAST(excluded.value AS INTEGER) > CAST(app_settings.value AS INTEGER) THEN excluded.value ELSE app_settings.value END', [`pnomax:${pj}`, String(no)]]);
    stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CASE WHEN CAST(excluded.value AS INTEGER) > CAST(app_settings.value AS INTEGER) THEN excluded.value ELSE app_settings.value END', [`pnomax:${pj2}`, String(no2)]]);

    // 對話、通知與送審／審查紀錄（掛在卡片上）
    const code = codeUsed ? null : 'DEMO';
    const ref = c => (code ? `${code}-${c.no}` : T.ref(c));
    const msgs = [];
    const msg = (author, text, { to = [], ask = null, reply = null, ago, cardOf = null, notify = [] } = {}) => { const m = { id: randId('msg'), author, text, to, ask, reply, at: iso(ago), cardOf, notify }; msgs.push(m); return m; };
    const W = T.msgs(ref, { mail, mobile, ics, dec });
    const m1 = msg(po.id, W[0], { to: [dev.id], ask: [dev.id], ago: 3 * H, cardOf: mail });
    msg(dev.id, W[1], { to: [po.id], ask: [], reply: m1.id, ago: 3 * H - 5 * M, cardOf: mail });
    msg(dev.id, W[2], { to: [po.id], ask: [], ago: 90 * M, cardOf: mail });
    const q = msg(dev.id, W[3], { to: [po.id], ask: [po.id], ago: 60 * M, cardOf: mail });
    msg(po.id, W[4], { to: [dev.id], ask: [], reply: q.id, ago: 50 * M, cardOf: mail });
    msg(ux.id, W[5], { to: [me.id], ask: [me.id], ago: 40 * M, cardOf: mobile, notify: [me.id] });
    msg(dev.id, W[6], { to: [me.id], ask: [], ago: 10 * M, cardOf: dec, notify: [me.id] });
    msg(dev.id, W[7], { to: [me.id], ask: [], ago: 30 * M, cardOf: ics, notify: [me.id] });
    msg(po.id, W[8], { to: [me.id], ask: [], ago: 15 * M, notify: [me.id] });
    for (const m of msgs) {
      stmts.push(['INSERT INTO messages (id, author_id, text, reply_to, request_id, reply_from, project, created_at) VALUES (?,?,?,?,?,?,?,?)', [m.id, m.author, m.text, m.reply, TAG + m.id, m.ask ? JSON.stringify(m.ask) : null, pj, m.at]]);
      for (const r of m.to) stmts.push(['INSERT INTO message_recipients (message_id, participant_id) VALUES (?,?)', [m.id, r]]);
      for (const r of m.notify) stmts.push(["INSERT INTO notifications (id, recipient_id, message_id, reasons, created_at) VALUES (?,?,?,'[\"mention\"]',?)", [randId('notif'), r, m.id, m.at]]);
      if (m.cardOf) stmts.push(['INSERT INTO card_msgs (card_seq, message_id) SELECT seq, ? FROM cards WHERE uid = ?', [m.id, m.cardOf.uid]]);
    }

    // 送審與審查紀錄（兩張卡：已通過的 signup 與待驗收的 ics）＋示範程式差異清單
    const sha1 = '1111111111111111111111111111111111111111', sha2 = '2222222222222222222222222222222222222222';
    const rMsg1 = randId('msg'), rMsg2 = randId('msg');
    const rvComment = (note, sha) => '\u001e' + JSON.stringify({ note, tests: [{ name: 'unit-tests', passed: true }], local: true, origins: [T.repos[0].url], summary: { repositories: [{ origin: T.repos[0].url, files: 1, added: 4, removed: 0, sha }], files: 1, added: 4, removed: 0 } });
    for (const rv of [
      { c: signup, mid: rMsg1, sha: sha1, base: '0000000000000000000000000000000000000000', note: T.rvNote, comment: T.rvComment, t1: iso(4 * H), t2: iso(3 * H + 30 * M) },
      { c: ics, mid: rMsg2, sha: sha2, base: sha1, note: T.rvNote2, comment: T.rvComment2, t1: iso(50 * M), t2: iso(35 * M) },
    ]) {
      stmts.push([`INSERT INTO card_reviews (id, card_seq, project, ev, version, actor_id, reviewer_id, reviewer_kind, tool, model, comment, diff_file, is_code, message_id, at)
        SELECT ?, seq, ?, 'request', ?, ?, ?, 'ai', 'claude', 'claude-sonnet-4-5', ?, NULL, 1, ?, ? FROM cards WHERE uid = ?`, [randId('rv'), pj, rv.sha, dev.id, ux.id, rvComment(rv.note, rv.sha), rv.mid, rv.t1, rv.c.uid]]);
      stmts.push([`INSERT INTO card_reviews (id, card_seq, project, ev, version, actor_id, reviewer_id, reviewer_kind, tool, model, comment, diff_file, is_code, message_id, at)
        SELECT ?, seq, ?, 'pass', ?, ?, ?, 'ai', 'codex', 'gpt-5-codex', ?, NULL, 1, ?, ? FROM cards WHERE uid = ?`, [randId('rv'), pj, rv.sha, ux.id, ux.id, rv.comment, rv.mid, rv.t2, rv.c.uid]]);
      const manifest = { version: rv.sha, source: 'local', contentAllowed: true, repositories: [{ origin: T.repos[0].url, base: rv.base, sha: rv.sha }], files: [{ origin: T.repos[0].url, name: T.rvFile, status: 'M', added: 4, removed: 0 }], expiresAt: now + 30 * 86400_000 };
      stmts.push([`INSERT INTO review_change_sets (card_seq, round_id, version, manifest) SELECT seq, ?, ?, ? FROM cards WHERE uid = ?`, [rv.mid, rv.sha, JSON.stringify(manifest), rv.c.uid]]);
      stmts.push([`INSERT INTO review_change_parts (card_seq, round_id, file_index, part, lines, expires_at) SELECT seq, ?, 0, 0, ?, ? FROM cards WHERE uid = ?`, [rv.mid, JSON.stringify(T.rvLines), now + 30 * 86400_000, rv.c.uid]]);
    }

    // 卡片附件（示意圖 PNG，不放真實檔案）
    const demoDocs = [];
    const pngBytes = Uint8Array.from(Buffer.from(SAMPLE_PNG_B64, 'base64'));
    const docId = randId('doc'), docAt = iso(42 * M);
    const rootFolder = 'card-files:' + pj;
    const hash = sha256 ? await sha256(pngBytes) : 'demo-sample-png';
    if (docStorage) await docStorage.put(`docs/${docId}`, pngBytes, { mime: 'image/png', name: T.attachName });
    demoDocs.push(docId);
    stmts.push(['INSERT INTO doc_folders (id, project, parent_id, name, created_by, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING', [rootFolder, pj, null, '卡片附件', ux.id, docAt]]);
    stmts.push([`INSERT INTO doc_folders (id, project, parent_id, name, created_by, created_at) SELECT 'card-files:' || seq || ':' || ?, ?, ?, ?, ?, ? FROM cards WHERE uid = ?`, [pj, pj, rootFolder, ref(mobile), ux.id, docAt, mobile.uid]]);
    stmts.push([`INSERT INTO docs (id, project, folder_id, name, ext, mime, size, sha256, uploader_id, created_at, updated_at, in_kb) SELECT ?, ?, 'card-files:' || seq || ':' || ?, ?, 'png', 'image/png', ?, ?, ?, ?, ?, 0 FROM cards WHERE uid = ?`, [docId, pj, pj, T.attachName, pngBytes.length, hash, ux.id, docAt, docAt, mobile.uid]]);
    stmts.push([`INSERT INTO card_attachments (doc_id, card_seq, note_id, human_only) SELECT ?, seq, NULL, 0 FROM cards WHERE uid = ?`, [docId, mobile.uid]]);

    // 示範專案不開放申請：新註冊的人申請清單裡不會出現它們
    let js = {}; try { js = JSON.parse((await db.get("SELECT value FROM app_settings WHERE key = 'join_settings'"))?.value || '{}') || {}; } catch {}
    stmts.push(["INSERT INTO app_settings (key, value) VALUES ('join_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify({ ...js, [pj]: { open: false, note: '' }, [pj2]: { open: false, note: '' } })]]);
    const mark = { project: pj, extraProjects: [pj2], projectName: pname, people: people.map(p => p.id), docs: demoDocs, addedMe: addedMe.length ? me.id : null, by: me.id, at: nowIso() };
    stmts.push(['INSERT INTO app_settings (key, value) VALUES (?, ?)', [DEMO_KEY, JSON.stringify(mark)]]);
    await db.batch(stmts);
    await afterChange?.();
    return { loaded: true, projectId: pj, projectName: pname, extraProjects: [pj2], cards: cards.length, messages: msgs.length, people: people.map(p => p.name) };
  });

  // 清除：只刪有標記的；示範專案裡有別人的訊息或卡就保留專案
  route('DELETE', '/api/admin/demo', async ({ ctx, me }) => {
    await adminOnly(ctx, me);
    const m = await loadMark();
    if (!m) throw new ApiError(404, 'NOT_FOUND', '沒有載入示範資料');
    const projs = [m.project, ...(m.extraProjects || [])];
    const ids = JSON.stringify(m.people || []), like = TAG + '%';
    for (const d of m.docs || []) if (docStorage) await docStorage.delete(`docs/${d}`).catch(() => {});
    const stmts = [];
    for (const p of projs) {
      const demoMsgs = `SELECT id FROM messages WHERE request_id LIKE '${TAG}%' AND project = ?`;
      const demoCards = `SELECT seq FROM cards WHERE request_id LIKE '${TAG}%' AND project = ?`;
      stmts.push(
        [`DELETE FROM notifications WHERE message_id IN (${demoMsgs})`, [p]],
        [`DELETE FROM message_recipients WHERE message_id IN (${demoMsgs})`, [p]],
        [`DELETE FROM decision_resolutions WHERE message_id IN (${demoMsgs})`, [p]],
        [`DELETE FROM card_msgs WHERE message_id IN (${demoMsgs}) OR card_seq IN (${demoCards})`, [p, p]],
        [`DELETE FROM card_log WHERE card_seq IN (${demoCards})`, [p]],
        [`DELETE FROM suggestions WHERE card_seq IN (${demoCards})`, [p]],
        [`DELETE FROM review_change_parts WHERE card_seq IN (${demoCards})`, [p]],
        [`DELETE FROM review_change_sets WHERE card_seq IN (${demoCards})`, [p]],
        [`DELETE FROM card_reviews WHERE card_seq IN (${demoCards})`, [p]],
        [`DELETE FROM card_attachments WHERE card_seq IN (${demoCards})`, [p]],
        ['DELETE FROM messages WHERE request_id LIKE ? AND project = ?', [like, p]],
        ['DELETE FROM cards WHERE request_id LIKE ? AND project = ?', [like, p]],
      );
    }
    if ((m.docs || []).length) {
      const docIds = JSON.stringify(m.docs);
      stmts.push(['DELETE FROM card_attachments WHERE doc_id IN (SELECT value FROM json_each(?))', [docIds]]);
      stmts.push(['DELETE FROM docs WHERE id IN (SELECT value FROM json_each(?))', [docIds]]);
    }
    stmts.push(
      ['DELETE FROM notifications WHERE recipient_id IN (SELECT value FROM json_each(?))', [ids]],
      ['DELETE FROM message_recipients WHERE participant_id IN (SELECT value FROM json_each(?))', [ids]],
      ['DELETE FROM ai_state WHERE participant_id IN (SELECT value FROM json_each(?))', [ids]],
      ['DELETE FROM dms WHERE human_id IN (SELECT value FROM json_each(?)) OR ai_id IN (SELECT value FROM json_each(?))', [ids, ids]],
      ['DELETE FROM participants WHERE id IN (SELECT value FROM json_each(?))', [ids]],
      ['DELETE FROM app_settings WHERE key = ?', [DEMO_KEY]],
    );
    await db.batch(stmts);
    // 專案：還有別人的訊息或卡就保留
    let keptProject = false;
    const rm = [];
    let js = {}; try { js = JSON.parse((await db.get("SELECT value FROM app_settings WHERE key = 'join_settings'"))?.value || '{}') || {}; } catch {}
    let rvAll = {}; try { rvAll = JSON.parse((await db.get("SELECT value FROM app_settings WHERE key = 'review'"))?.value || '{}') || {}; } catch {}
    let jsChanged = false, rvChanged = false;
    const gone = [];
    for (const p of projs) {
      const others = await db.get('SELECT (SELECT COUNT(*) FROM messages WHERE project = ?) + (SELECT COUNT(*) FROM cards WHERE project = ?) AS n', p, p);
      if (others?.n) { if (p === m.project) keptProject = true; continue; }
      gone.push(p);
      rm.push(
        ['DELETE FROM doc_folders WHERE project = ?', [p]],
        ['DELETE FROM projects WHERE id = ?', [p]],
        ['DELETE FROM project_events WHERE project_id = ?', [p]],
        ['DELETE FROM app_settings WHERE key IN (?, ?, ?, ?)', ['slug:' + p, 'pcode:' + p, 'pnomax:' + p, 'repo:' + p]],
      );
      if (js[p]) { delete js[p]; jsChanged = true; }
      if (rvAll[p]) { delete rvAll[p]; rvChanged = true; }
    }
    if (gone.length) {
      const fallback = (await db.all('SELECT id FROM projects WHERE archived = 0 ORDER BY created_at, id')).find(r => !gone.includes(r.id))?.id || '';
      const goneSet = new Set(gone);
      for (const p of await db.all('SELECT id, projects FROM participants')) {
        const list = p.projects.split(',').filter(Boolean);
        if (!list.some(x => goneSet.has(x))) continue;
        const left = list.filter(x => !goneSet.has(x));
        rm.push(['UPDATE participants SET projects = ? WHERE id = ?', [(left.length ? left : [fallback]).filter(Boolean).join(','), p.id]]);
      }
    }
    if (jsChanged) rm.push(["INSERT INTO app_settings (key, value) VALUES ('join_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(js)]]);
    if (rvChanged) rm.push(["INSERT INTO app_settings (key, value) VALUES ('review', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify(rvAll)]]);
    if (rm.length) await db.batch(rm);
    await afterChange?.();
    return { cleared: true, keptProject, projectName: m.projectName };
  });
}
