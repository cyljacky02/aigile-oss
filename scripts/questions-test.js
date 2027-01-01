// 重現測試：[需確認] 選項按鈕解析放寬＋格式錯時回提醒
// 修正前：「問題N：」下面直接列 A./B.（漏「選項：」）、「選項：」寫在「問題N：」前面，都不會變按鈕
// 用法：node scripts/questions-test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { parseQuestions as serverParse, optionWarnings } from '../src/messages/questions.ts';
import { createApp } from '../src/core.ts';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
let db;

// React 與伺服器共用解析器，確認網頁仍直接引用這一份。
const src = fs.readFileSync(new URL('../web/src/shared/auth-reply/logic.ts', import.meta.url), 'utf8');
assert.match(src, /import \{ parseQuestions, type Question \} from ['"]\.\.\/\.\.\/\.\.\/\.\.\/src\/messages\/questions\.ts['"]/);
assert.match(src, /export \{ parseQuestions, type Question \}/);
const webParse = serverParse;
const shape = qs => qs.map(q => `${q.named ? '問題' + q.no : '單題'}:${q.opts.map(o => o.key).join('')}`).join(' | ');

const CASES = [
  // （PO）：問題1 下面直接列 A./B./C.，漏「選項：」
  ['[需確認] 【示範平台】公開前我先掃了 GitHub 上 159 筆提交。\n- 公開幾乎收不回來\n問題1：怎麼做？\nA. 不公開，你在 GitHub 網頁打他信箱邀請（我建議）\nB. 公開，先拿掉名字再公開\nC. 先不開', '問題1:ABC', 0],
  // （UX）：「選項：」寫在「問題 1：」前面，問題 2 沒有「選項：」
  ['[需確認] 整體排版重整的設計好了，請選兩題。\n\n選項：\n問題 1：風格？\nA. 清爽專業（我建議）\nB. 深色側欄\nC. 溫暖柔和\n問題 2：頂欄要不要加搜尋？\nA. 要（我建議）\nB. 先不要', '問題1:ABC | 問題2:AB', 0],
  // PO 漏「選項：」又沒寫「問題1：」：不出按鈕，回提醒
  ['[需確認] 要不要把預覽站開起來？\nA. 開\nB. 先不要', '', 1],
  // 規格 3.9.1 的正確寫法：照舊
  ['[需確認] 產品接受度\n\n剩餘風險：\n①正式建置被既有樣式預算擋住\n②案件保存重載要等服務\n\n問題1：要不要另開一張卡處理樣式預算？\n選項：\nA. 另開卡\nB. 不另開，先記在原卡\n\n問題2：接受先這樣部分接受嗎？\n選項：\nA. 接受，維持待驗收\nB. 不接受，等全部完成', '問題1:AB | 問題2:AB', 0],
  // 題目下面先列 ①② 說明、再寫「選項：」：以「選項：」底下那組為準
  ['[需確認] 部署方式\n問題1：要不要先上預覽站？\n①多 10 分鐘\n②比較穩\n選項：\nA. 要\nB. 不要', '問題1:AB', 0],
  // 單題、照規格（沒寫問題1）
  ['[需確認] 要開新帳號嗎？\n選項：\nA. 開\nB. 先不要', '單題:AB', 0],
  // 沒有任何選項提示的條列只是文字，也不提醒
  ['[需確認] 先跟你說明一下風險：\n①一\n②二\n同意就照辦', '', 0],
  // 兩題但第二題沒列選項：提醒第 2 題
  ['[需確認] 兩件事\n問題1：做 A 嗎？\n選項：\nA. 做\nB. 不做\n問題2：什麼時候？\n今天或明天都可以\n補充：A. 今天也行', '問題1:AB', 1],
  // ---- 認得的寫法 ----
  ['[需確認] 驗收\n選項：A. 通過 B. 退回', '單題:AB', 0, '通過|退回'],
  ['[需確認] 驗收\n選項：\nA. 通過 B. 退回', '單題:AB', 0, '通過|退回'],
  ['[需確認] 驗收\n選項：A、通過；B、退回；C、晚點看', '單題:ABC', 0, '通過|退回|晚點看'],
  ['[需確認] 驗收\n選項：A. 通過\nB. 退回', '單題:AB', 0, '通過|退回'],
  ['[需確認] 功能好了，請驗收。選項：（A）通過 ／（B）退回', '單題:AB', 0, '通過|退回'],
  ['[需確認] 要上線嗎？選項：\nA. 上\nB. 不上', '單題:AB', 0, '上|不上'],
  // 項目符號＋「A（建議）：」
  ['[需確認] 流程現在偏死\n\n- 步驟沒有說明欄\n- 自訂步驟只能算「每張卡」\n\n選項：\n- A（建議）：放寬五項，並排一起修。\n- B：先做兩項：每步說明欄、自己寫完成條件。\n- C：先不改。\n\n你卡到的如果不在上面，直接回。', '單題:ABC', 0, '放寬五項，並排一起修。（建議）|先做兩項：每步說明欄、自己寫完成條件。|先不改。'],
  ['[需確認] 怎麼做\n**選項：**\n- **A.** 先做\n- **B.** 先不做', '單題:AB', 0, '先做|先不做'],
  ['[需確認] 怎麼做\n### 選項：\n**A（建議）**：先做\n**B**：先不做', '單題:AB', 0, '先做（建議）|先不做'],
  ['[需確認] 怎麼做\n選項：\n\n• A. 先做\n• B. 先不做', '單題:AB', 0, '先做|先不做'],
  ['[需確認] 怎麼做\n選項：\n- ①先做\n- ②先不做', '單題:①②', 0, '①先做|②先不做'.replace(/[①②]/g, '')],
  ['[需確認] 兩題\n問題1：做嗎？選項：A. 做 B. 不做\n問題2：哪天？\n選項：\n- A. 今天\n- B. 明天', '問題1:AB | 問題2:AB', 0, '做|不做|今天|明天'],
  ['[需確認] 驗收\n選項：\n1. A：通過\n2. B：退回', '單題:AB', 0, '通過|退回'],
  // ---- 不能變成按鈕的說明文字 ----
  ['[需確認] 兩案差別：\n- A：快，但要停機\n- B：慢\n請給意見', '', 0],
  ['[需確認] 請選\n問題1：差在哪？\n- A：快\n- B：慢\n選項：\nA. 快的\nB. 慢的', '問題1:AB', 0, '快的|慢的'],
  ['[需確認] 請選\n選項：\nA. 做\nB. 不做\n\n補充：\n- A：要停機\n- B：不用', '單題:AB', 0, '做|不做'],
  ['[需確認] 規格裡的「選項：」寫法改了，同意就照辦', '', 0],
  // 既有寫法：選項文字裡剛好有 B.、粗體，不拆也不改
  ['[需確認] 怎麼做\n選項：\nA. 先做 A 再做 B. 的部分\nB. **都不做**', '單題:AB', 0, '先做 A 再做 B. 的部分|**都不做**'],
  // ---- 有「選項：」但認不得：擋下 ----
  ['[需確認] 缺角色\n選項：加人、授權我暫代、先不做', '', 1],
  ['[需確認] 怎麼做\n選項：\n1. 做\n2. 不做', '', 1],
  ['[需確認] 怎麼做，選項：做或不做', '', 1],
  ['[需確認] 怎麼做\n選項：\nA. 做\n\nB. 不做', '', 1],
  ['[需確認] 兩題\n問題1：做嗎？\n選項：\nA. 做\nB. 不做\n問題2：哪天？\n選項：今天／明天', '問題1:AB', 1],
];

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-q-'));
try {
  for (const [text, want, warn, labels] of CASES) {
    assert.equal(shape(serverParse(text)), want, `伺服器解析：${text.slice(0, 30)}`);
    assert.equal(shape(webParse(text)), want, `網頁解析：${text.slice(0, 30)}`);
    assert.equal(optionWarnings(text).length, warn, `提醒：${text.slice(0, 60)}`);
    if (labels !== undefined) for (const parse of [serverParse, webParse]) assert.equal(parse(text).flatMap(q => q.opts.map(o => o.label)).join('|'), labels, `選項文字：${text.slice(0, 60)}`);
    assert.deepEqual(webParse(text), serverParse(text), `兩邊一致：${text.slice(0, 60)}`);
  }
  assert.equal(optionWarnings('[進度] 選一個\nA. x\nB. y').length, 0, '不是 [需確認] 不提醒');

  // API：AI 發 [需確認] 格式錯，回應帶 warnings；正確就沒有
  db = await openTestDb(path.join(dataDir, 'x.db'));
  const app = createApp({ db, storage: dbStorage(db), docText: '', config: { openJoin: '1', rateLimitPerMin: '10000' } });
  const call = async (token, p, method = 'GET', body) => { const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost'); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PO', role: '產品負責', name: 'claude-PO', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  // AI 發錯格式先擋（附範例），同一草稿第 3 次照送，只說明、不再叫它重發
  let r = await call(ai.token, '/api/messages', 'POST', { requestId: 'q1', project: '預設專案', recipientIds: [boss.participant.participantId], text: CASES[2][0] });
  assert.equal(r.status, 400, 'AI 發錯格式：先擋'); assert.match(r.body.error.message, /沒有變成按鈕[\s\S]*範例[\s\S]*選項：\nA\. /, '附正確範例');
  await call(ai.token, '/api/messages', 'POST', { requestId: 'q1b', project: '預設專案', recipientIds: [boss.participant.participantId], text: CASES[2][0] });
  r = await call(ai.token, '/api/messages', 'POST', { requestId: 'q1c', project: '預設專案', recipientIds: [boss.participant.participantId], text: CASES[2][0] });
  assert.equal(r.status, 201, '第 3 次照送'); assert.ok(r.body.warnings.some(w => /已擋過 2 次，這次照送/.test(w)) && !r.body.warnings.some(w => /重發/.test(w)), '照送只說明、不叫它重發');
  r = await call(ai.token, '/api/messages', 'POST', { requestId: 'q3', project: '預設專案', recipientIds: [boss.participant.participantId], replyFrom: [boss.participant.participantId], text: '[需確認] 等你在網頁重發 Token，好了回我一聲' });
  assert.equal(r.status, 201, '完全沒選項的 [需確認]（等人做事）照舊放行'); assert.ok(!r.body.warnings?.length);
  r = await call(ai.token, '/api/messages', 'POST', { requestId: 'q2', project: '預設專案', recipientIds: [boss.participant.participantId], text: CASES[0][0] });
  assert.ok(!r.body.warnings?.length, '放寬後認得的寫法：不提醒');
  // 有「選項：」卻認不得，當場擋；同一行連寫放行
  const post = (id, text) => call(ai.token, '/api/messages', 'POST', { requestId: id, project: '預設專案', recipientIds: [boss.participant.participantId], replyFrom: [boss.participant.participantId], text });
  r = await post('p1', '[需確認] 缺測試角色\n選項：加人、授權我暫代、先不做');
  assert.equal(r.status, 400, '選項沒寫代號：擋'); assert.match(r.body.error.message, /沒有變成按鈕[\s\S]*一個選項一行[\s\S]*範例/);
  r = await post('p2', '[需確認] 兩題都要選\n問題1：做嗎？\n選項：\nA. 做\nB. 不做\n問題2：哪天？\n選項：今天／明天');
  assert.equal(r.status, 400, '其中一題寫錯：擋'); assert.match(r.body.error.message, /問題2有「選項：」/);
  r = await post('p3', '[需確認] 請驗收\n選項：A. 通過 B. 退回');
  assert.equal(r.status, 201, '同一行連寫：放行'); assert.ok(!r.body.warnings?.length, '不提醒');
  console.log('questions-test：全部通過');
} catch (err) {
  console.error('questions-test 失敗：', err.message);
  process.exitCode = 1;
} finally {
  await db?.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
