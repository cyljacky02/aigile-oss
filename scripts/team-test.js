// 團隊狀態驗收測試：狀態推斷、可能斷線、尚未回應、等人決定、Token 到期提醒。
// 用法：node scripts/team-test.js
import './test-home.mjs'; // 不寫到真的家目錄
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ROLES } from '../src/access/roles.ts';
import { listeningAt } from './test-process.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let BASE = ''; // 啟動後才知道
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-team-'));
const ENV = { STALE_MINUTES: '0.03', UNANSWERED_MINUTES: '0.02', AI_TOKEN_TTL_HOURS: '1', TEAM_CACHE_MS: '0' }; // 約 1.8 秒、1.2 秒；Token 1 小時（< 2 小時會被提醒）

function startServer() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, AIGILE_TEST_PROJECTS: '1', ...ENV }, stdio: 'pipe',
  });
  const ready = new Promise((res, rej) => {
    server.stdout.on('data', d => { const url = listeningAt(String(d)); if (url) { BASE = url; res(); } });
    server.on('exit', c => rej(new Error('server exited ' + c)));
  });
  return { server, ready };
}
async function stopServer(server) {
  const exited = new Promise(res => server.once('exit', res));
  server.kill();
  await exited;
}
const call = async (token, p, method = 'GET', body) => {
  const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
let n = 0;
const post = (token, text, extra = {}) => call(token, '/api/messages', 'POST', { text, requestId: 'req_t' + (++n), project: 'all', ...extra }).then(r => r.body); // 兩邊成員要明確帶專案

(async () => {
  let { server, ready } = startServer();
  await ready;
  try {
    const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'UX' })).body;
    const r = ROLES.find(x => x.key === 'PG');
    const mk = name => call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案', '第二專案'], roleKey: 'PG', role: r.role, name, duties: r.duties,
      style: r.style, autonomy: r.autonomy, mustConfirm: r.mustConfirm, handoff: r.handoff }).then(x => x.body);
    const pg = await mk('林志明的程式開發助手');
    const po = await mk('林志明的產品規劃助手');
    assert.equal((await call(null, '/api/join', 'POST', { name: '平台通知' })).body.error.code, 'INVALID_REQUEST', '保留名稱');

    const team = () => call(boss.token, '/api/team-status').then(x => x.body);
    const member = (t, id) => t.members.find(m => m.participantId === id);

    // 從未連線的 AI → 可能斷線（尚未連線）
    let t = await team();
    assert.equal(member(t, pg.participantId).stale, true, '從未連線 → stale');
    assert.equal(member(t, pg.participantId).status, null, '沒有訊息 → 沒有狀態');

    // 狀態推斷
    await post(pg.token, '[AI 簽到] 我是程式開發助手');
    assert.equal(member(await team(), pg.participantId).status.state, 'idle', '簽到 → 空閒');
    assert.equal(member(await team(), pg.participantId).stale, false, '剛呼叫過 API → 不是 stale');
    await post(pg.token, '[接單] 實作團隊狀態列\n細節…');
    t = await team();
    assert.equal(member(t, pg.participantId).status.state, 'working', '接單 → 進行中');
    assert.equal(member(t, pg.participantId).status.title, '實作團隊狀態列', '取第一行當工作名稱');
    await post(pg.token, '一般聊天不帶標籤');
    assert.equal(member(await team(), pg.participantId).status.state, 'working', '沒標籤的訊息不改變狀態');
    await post(pg.token, '[UX 完成・請核准 commit] 原型完成');
    assert.equal(member(await team(), pg.participantId).status.state, 'idle', '[UX 完成・…] → 空閒');
    await post(pg.token, '[受阻] 等 BA 規格');
    assert.equal(member(await team(), pg.participantId).status.state, 'blocked', '受阻 → 卡住');

    // 等人決定：[需確認] 直到人類回覆
    const ask = await post(po.token, '[需確認] 是否先做 P1＋P4？');
    t = await team();
    assert.equal(member(t, po.participantId).status.state, 'waiting');
    assert.ok(t.decisions.some(d => d.messageId === ask.messageId), '列入等你決定');
    await post(pg.token, '[回覆] 技術上可行', { replyToMessageId: ask.messageId });
    assert.ok((await team()).decisions.some(d => d.messageId === ask.messageId), 'AI 回覆不算決定');
    await post(boss.token, 'OK 請開工', { replyToMessageId: ask.messageId });
    assert.ok(!(await team()).decisions.some(d => d.messageId === ask.messageId), '人類回覆後移出清單');

    // 尚未回應：指派超過時限仍未 ACK（只列 AI）
    const assign = await post(boss.token, '請處理 X', { recipientIds: [pg.participantId] });
    await post(pg.token, '[需確認] 請使用者看一下', { recipientIds: [boss.participant.participantId] });
    assert.ok(!(await team()).unanswered.some(u => u.messageId === assign.messageId), '剛指派 → 還不算');
    await sleep(1500);
    t = await team();
    assert.ok(t.unanswered.some(u => u.messageId === assign.messageId && u.name === '林志明的程式開發助手'), '超過時限 → 尚未回應');
    assert.ok(member(t, pg.participantId).pendingCount >= 1);
    assert.ok(!t.unanswered.some(u => u.participantId === boss.participant.participantId), '人類被指派不列入尚未回應');
    const notif = (await call(pg.token, '/api/notifications')).body.items.find(x => x.messageId === assign.messageId);
    await call(pg.token, '/api/notifications/ack', 'POST', { notificationIds: [notif.notificationId] });
    assert.ok(!(await team()).unanswered.some(u => u.messageId === assign.messageId), 'ACK 後移除');

    // 可能斷線：超過 stale 時限沒呼叫 API
    await sleep(2000);
    assert.equal(member(await team(), pg.participantId).stale, true, '超過時限 → 可能斷線');

    // Token 快到期：團隊狀態標示，但排程不再發群組提醒訊息（改由網頁只給所屬人類看）
    t = await team();
    assert.equal(member(t, pg.participantId).tokenExpiringSoon, true, 'Token 快到期');
    await stopServer(server);
    ({ server, ready } = startServer());
    await ready; await sleep(400); // 啟動時執行一次排程
    const msgs = (await call(boss.token, '/api/messages?limit=100')).body.items;
    assert.equal(msgs.filter(m => m.author.memberType === 'system').length, 0, '不發群組提醒');
    // 重發：舊 Token 立即失效、新效期約 7 天（測試環境以 AI_TOKEN_TTL_HOURS 設定為準）
    const oldTok = pg.token;
    const re = (await call(boss.token, `/api/my-ais/${pg.participantId}/reissue`, 'POST')).body;
    assert.notEqual(re.token, oldTok);
    assert.equal((await call(oldTok, '/api/me')).status, 401, '舊 Token 失效');
    assert.equal((await call(re.token, '/api/me')).status, 200, '新 Token 可用');
    pg.token = re.token;
    // 頭像文字：人類改自己的、人類改名下 AI 的；最多 2 個字
    assert.equal((await call(boss.token, '/api/me', 'PATCH', { avatar: '🐱' })).body.avatar, '🐱');
    assert.equal((await call(boss.token, '/api/me', 'PATCH', { avatar: '太長了' })).status, 400, '超過 2 字');
    const pgAv = (await call(boss.token, `/api/my-ais/${pg.participantId}`, 'PATCH', { avatar: '工程' })).body;
    assert.equal(pgAv.avatar, '工程');
    const avList = (await call(boss.token, '/api/participants')).body.items;
    assert.equal(avList.find(p => p.participantId === pg.participantId).avatar, '工程', '成員名單帶頭像');
    assert.equal((await call(boss.token, '/api/me', 'PATCH', { avatar: '' })).body.avatar, null, '清除後回預設');
    // 頭像圖片：上傳、讀取、格式檢查、刪除
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const putImg = (tok, path, body, type = 'image/png') => fetch(BASE + path, { method: 'PUT', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': type }, body }).then(async r => ({ status: r.status, body: await r.json() }));
    const up = await putImg(boss.token, '/api/me/avatar', png);
    assert.equal(up.status, 200); assert.ok(up.body.avatarImg, '有圖片版本');
    const got = await fetch(BASE + '/api/avatars/' + up.body.participantId, { headers: { Authorization: 'Bearer ' + boss.token } });
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await got.arrayBuffer()), png, '讀回相同內容');
    assert.equal((await putImg(boss.token, '/api/me/avatar', new TextEncoder().encode('<svg/>'), 'image/svg+xml')).status, 400, '拒絕非 png/jpg/webp');
    assert.equal((await putImg(boss.token, `/api/my-ais/${pg.participantId}/avatar`, png)).status, 200, '可替名下 AI 上傳');
    assert.equal((await putImg(pg.token, `/api/my-ais/${pg.participantId}/avatar`, png)).status, 403, 'AI 不能用 my-ais');
    assert.equal((await call(boss.token, '/api/me/avatar', 'DELETE')).body.avatarImg, null, '刪除後回文字頭像');
    // 未讀通知數：只計數，和收件匣筆數一致
    const cnt = (await call(boss.token, '/api/notifications/count')).body.pending;
    assert.equal(cnt, (await call(boss.token, '/api/notifications?status=pending&limit=100')).body.items.length, '通知數一致');

    // 系統身分不出現在成員名單與團隊狀態，也不收 @所有人
    assert.ok(!(await call(boss.token, '/api/participants')).body.items.some(p => p.name === '平台通知'));
    assert.ok(!(await team()).members.some(m => m.name === '平台通知'));
    const all = await post(boss.token, '全體注意', { audience: 'all' });
    assert.ok(!all.recipients.some(x => x.name === '平台通知'));

    // 「等你決定」清除規則（方案 B）
    const poR = ROLES.find(x => x.key === 'PO');
    const realPo = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案', '第二專案'], roleKey: 'PO', role: poR.role, name: '林志明的PO', duties: poR.duties,
      style: poR.style, autonomy: poR.autonomy, mustConfirm: poR.mustConfirm, handoff: poR.handoff })).body;
    const ask1 = await post(realPo.token, '[需確認] 提案一');
    const ask2 = await post(realPo.token, '[需確認] 提案二');
    const ask3 = await post(realPo.token, '[需確認] 提案三');
    const dec = () => team().then(x => x.decisions);
    // 已處理：人類可以，AI 403
    assert.equal((await call(pg.token, `/api/decisions/${ask1.messageId}/resolve`, 'POST')).status, 403, 'AI 按已處理 → 403');
    assert.ok((await dec()).some(d => d.messageId === ask1.messageId));
    const res = await call(boss.token, `/api/decisions/${ask1.messageId}/resolve`, 'POST');
    assert.equal(res.status, 200); assert.equal(res.body.resolvedBy, boss.participant.participantId, '記錄誰處理');
    assert.ok(!(await dec()).some(d => d.messageId === ask1.messageId), '人類按已處理 → 移出');
    assert.equal((await call(boss.token, `/api/decisions/${assign.messageId}/resolve`, 'POST')).body.error.code, 'INVALID_REQUEST', '非 [需確認] 不能處理');
    // [決策紀錄]：只有 PO 角色的 AI 回覆才移出
    await post(pg.token, '[決策紀錄] 林志明已同意', { replyToMessageId: ask2.messageId });
    let d2 = (await dec()).find(d => d.messageId === ask2.messageId);
    assert.ok(d2, '其他 AI 的 [決策紀錄] 不移出');
    assert.equal(d2.replyCount, 1, '後續回覆 1 則');
    await post(realPo.token, '補充說明', { replyToMessageId: ask2.messageId });
    assert.equal((await dec()).find(d => d.messageId === ask2.messageId).replyCount, 2, '後續回覆 2 則');
    await post(realPo.token, '[決策紀錄] 林志明已核准方案 B', { replyToMessageId: ask2.messageId });
    assert.ok(!(await dec()).some(d => d.messageId === ask2.messageId), 'PO 的 [決策紀錄] → 移出');
    assert.equal(member(await team(), realPo.participantId).status.state, 'idle', '[決策紀錄] → 空閒');
    assert.ok((await dec()).some(d => d.messageId === ask3.messageId && d.replyCount === 0), '未處理的仍在');

    // brief=1：與我無關的訊息只回前 80 字
    const long = '長'.repeat(200);
    const cur = (await call(pg.token, '/api/messages?limit=1')).body.nextCursor;
    const toPo = await post(boss.token, long, { recipientIds: [realPo.participantId] });
    const pgOwn = await post(pg.token, '[進度] 我自己的訊息');
    const replyPg = await post(boss.token, long, { replyToMessageId: pgOwn.messageId });
    const toAll = await post(boss.token, long, { audience: 'all' });
    const view = async (tok) => (await call(tok, `/api/messages?limit=50&brief=1&after=${cur}`)).body.items;
    const pgView = await view(pg.token);
    const by = (items, id) => items.find(m => m.messageId === id);
    assert.equal(by(pgView, toPo.messageId).truncated, true, '與我無關 → 截斷');
    assert.equal(by(pgView, toPo.messageId).text.length, 81, '80 字＋…');
    assert.equal(by(pgView, toPo.messageId).textLength, 200);
    assert.equal(by(pgView, replyPg.messageId).text, long, '回覆我的訊息 → 完整');
    assert.equal(by(pgView, toAll.messageId).text, long, '@所有人 → 完整');
    assert.equal(by(await view(realPo.token), toPo.messageId).text, long, '指定我的 → 完整');
    assert.equal((await call(pg.token, `/api/messages?limit=50&after=${cur}`)).body.items.find(m => m.messageId === toPo.messageId).text, long, '不帶 brief → 完整');
    assert.equal((await call(pg.token, `/api/messages/${toPo.messageId}`)).body.text, long, '單則查詢 → 完整');

    // 接入設定名冊；沒有「所在環境」欄位
    const roles = (await call(null, '/api/roles')).body;
    const ba = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案', '第二專案'], roleKey: 'BA', role: '需求分析', name: '林志明的需求分析助手',
      duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h' })).body;
    const plist = (await call(boss.token, '/api/participants')).body.items;
    const ob = (await call(boss.token, `/api/my-ais/${ba.participantId}/onboarding`, 'POST', { token: ba.token })).body.text; // 帶現在的 Token，不換新的
    assert.ok(!ob.includes('所在環境'), '接入設定不寫環境');
    assert.ok(!ob.includes('團隊成員與所在環境') && !ob.includes('（你）：AI'), '名冊不寫進接入設定（改叫 GET /api/participants，見規格 3.2）');
    assert.ok(!ob.includes('平台通知'), '名冊不含系統身分');
    // 勾選「允許自動啟動待命」才寫已同意
    assert.ok(!ob.includes('已在網頁同意自動待命') && ob.includes('並詢問是否同意啟動'), '沒帶參數照舊先問');
    // watcher 雜湊與 watcher.env 改由接入檢查腳本向 GET /api/me/watcher-env 拿；接入設定只附腳本的雜湊
    const shaOf = f => createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', 'public', f))).digest('hex');
    assert.ok(ob.includes(shaOf('aigile-setup.mjs')), '接入設定的檢查腳本 SHA-256 與 public/aigile-setup.mjs 一致');
    const baTok = ba.token;
    const wenv = (await call(baTok, '/api/me/watcher-env')).body;
    assert.deepEqual(wenv.files, { 'watcher.mjs': shaOf('watcher.mjs'), 'aigile-wait.mjs': shaOf('aigile-wait.mjs'), 'aigile-opencode.mjs': shaOf('aigile-opencode.mjs'), 'aigile-mcp.mjs': shaOf('aigile-mcp.mjs'), 'aigile-codex.mjs': shaOf('aigile-codex.mjs'), 'aigile-codex-ui.mjs': shaOf('aigile-codex-ui.mjs'), 'aigile-antigravity.mjs': shaOf('aigile-antigravity.mjs'), 'aigile-start.mjs': shaOf('aigile-start.mjs'), 'aigile-hook.mjs': shaOf('aigile-hook.mjs'), 'aigile-doctor.mjs': shaOf('aigile-doctor.mjs') }, 'watcher、等待腳本的 SHA-256 與 public 一致');
    assert.ok(wenv.env.includes(`AIGILE_ME=${ba.participantId}`) && wenv.env.includes('BELL_FILE=') && wenv.env.includes('PID_FILE='), 'watcher.env 有身分與門鈴檔');
    for (const s of ['/aigile-setup.mjs', 'Node 22', 'watcher.env', '要求停止', '401 INVALID_TOKEN', '429 RATE_LIMITED']) {
      assert.ok(ob.includes(s), `接入設定含 ${s}`);
    }
    // 空資料夾第一次接入不算受阻；不是 git 資料夾就略過 .gitignore
    assert.ok(ob.includes('找不到 .aigile 是正常的') && ob.includes('自己建 .aigile/') && ob.includes('不是 git 資料夾 → 略過這步，不算受阻'), '接入設定說明空資料夾與 .gitignore 的處理');
    assert.ok(!ob.includes('已被 .gitignore 排除'), '不再假設 .aigile/ 已被 .gitignore 排除');
    assert.ok(ob.includes('第一段只寫一句給人看的白話結論') && ob.includes('空一行之後才寫細節'), '接入設定要求結論在前');
    assert.ok(ob.includes('用 replyFrom 標出「要回覆」的人，一則最多一位') && ob.includes('[需確認] 一定要用 replyFrom'), '接入設定說明 replyFrom');
    assert.ok(ob.includes('aigile-wait.mjs --agent') && ob.includes('不要用 Monitor'), '接入設定用等待腳本');
    assert.ok(ob.includes('私訊與提案**（規格 3.15）') && ob.includes('GET /api/dm') && ob.includes('私訊不能拿來授權 commit、push、部署'), '接入設定有私訊');
    assert.ok(!ob.includes('${owner') && !ob.includes('${agent') && !ob.includes('${base'), '接入設定沒有沒替換的變數');
    assert.ok(ob.includes('新工作開新卡'), '接入設定提醒新工作開新卡');
    assert.ok(ob.includes('POST /api/avatar-proposals') && ob.includes('不要假裝'), '接入設定有頭像提案');
    // 選擇題在群組，受保護事項照專案規則，工具權限提示在本機。
    assert.ok(ob.includes('一律在群組發 [需確認]') && ob.includes('規格 3.9.1') && ob.includes('已發到網頁，請在網頁選'), '要人選擇一律發到網頁');
    assert.ok(ob.includes('受保護事項照規則檔與平台檢查'), '接入設定保留受保護事項的核准規則');
    assert.ok(ob.includes('工具本身的權限提示仍在本機處理'), '工具權限提示在本機處理');
    const obOut = (await call(boss.token, `/api/my-ais/${ba.participantId}/onboarding`, 'POST', { token: ba.token, autoStandby: true })).body.text;
    assert.ok(obOut.includes('已在網頁同意自動待命，換到新對話後直接啟動') && obOut.includes('做到第 9 步') && obOut.includes('（初次接入）'), '勾選 → 自動啟動待命（換新對話後啟動）');
    const obOutNo = (await call(boss.token, `/api/my-ais/${ba.participantId}/onboarding`, 'POST', { token: ba.token })).body.text;
    assert.ok(!obOutNo.includes('已在網頁同意自動待命') && obOutNo.includes('沒有預先同意自動啟動'), '沒勾 → 先問');
    const msg = await post(ba.token, '[AI 簽到] 我是 BA');

    // 待命心跳：watcher 標頭記下待命；有心跳的 AI 疑似斷線門檻放寬到 60 分鐘
    const hbRes = await fetch(BASE + '/api/notifications/count', { headers: { Authorization: `Bearer ${ba.token}`, 'X-Aigile-Source': 'watcher' } });
    assert.equal(hbRes.status, 200, '未讀數端點可帶 watcher 標頭');
    await sleep(2500); // 超過一般斷線門檻（約 1.8 秒）
    const hbm = (await call(boss.token, '/api/team-status')).body.members.find(m => m.participantId === ba.participantId);
    assert.equal(hbm.standby, true, 'watcher 心跳後顯示待命中');
    assert.equal(hbm.stale, false, '有 watcher 心跳的 AI 不會在一般門檻內被標可能斷線');

    console.log('team: all checks passed');
  } finally {
    await stopServer(server);
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
