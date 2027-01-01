// 驗收測試：門鈴不擋回應、邀請撞名可重試、watcher 喚醒啟動失敗不卡住、舊腳本不再公開
// 修正前：
//   - 邀請先標已用、再建人；中間名稱被搶走 → 500，邀請燒掉
//   - 喚醒指令啟動失敗（沒有 exit 事件）後 running 一直是 true，之後每次門鈴都只「排隊補跑」
//   - public/wait-for-bell.js、public/wake-qa.mjs 仍公開可下載
// 用法：node scripts/bell-invite-wake-test.js
import { stopChild, stopServer } from './test-process.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.js';
import { openTestDb } from './test-db.js';
import { dbStorage } from '../src/storage-db.ts';
import { testToken } from './test-token.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-t1-'));
const raw = await openTestDb(path.join(dataDir, 'switch.db'));
const bells = []; // 送出的門鈴
const live = { toPeople: (ids, type) => { if (type === 'doorbell') bells.push({ ids }); }, connectedIds: () => [], dropPerson() {}, size: () => 0 };
const app = createApp({ db: raw, storage: dbStorage(raw), docText: '', live, config: { openJoin: '1', rateLimitPerMin: '100000', authFailLimit: '1000' } });
const call = async (token, p, method = 'GET', body) => {
  const r = await app(new Request('http://localhost' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }), 'http://localhost');
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
let server, watcher;

try {
  const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
  const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: 'PG', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
  const aiTok = (await testToken(raw, ai.participantId));

  // B6：門鈴在背景送，發文不等它；同時進行的別的請求先結束也送得到
  const [post] = await Promise.all([
    call(boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: 'b6', recipientIds: [ai.participantId], text: '請看' }),
    call(boss.token, '/api/me'),
  ]);
  assert.equal(post.status, 201);
  await app.flushBells();
  assert.ok(bells.some(b => b.ids.includes(ai.participantId)), '門鈴送到');

  // B8：兩個人同時用同一個名稱接受邀請 → 一個成功、一個 409；輸的人邀請還能用，換名稱重試成功
  const invites = await Promise.all(['王小明', '李小華'].map(name => call(boss.token, '/api/invites', 'POST', { name, projects: ['預設專案'] }).then(({ body }) => body)));
  const tries = await Promise.all(invites.map(({ token }) => call(null, '/api/auth/invite', 'POST', { token, name: '搶名字' }))), lost = tries.findIndex(({ status }) => status === 409);
  assert.deepEqual(tries.map(({ status }) => status).sort(), [200, 409], '撞名回 409（修正前 500）'); assert.equal(tries[lost].body.error.code, 'NAME_TAKEN');
  assert.equal((await raw.get('SELECT used_at FROM invites WHERE id = ?', invites[lost].invite.id)).used_at, null, '邀請沒有用掉');
  const retry = await call(null, '/api/auth/invite', 'POST', { token: invites[lost].token, name: '王小明' });
  assert.ok(retry.status < 300, '換名稱重試成功：' + JSON.stringify(retry.body).slice(0, 200));

  // B10：喚醒指令啟動失敗後，下一則通知還會再試（Windows：把 ComSpec 指到不存在的檔，讓 shell 啟動失敗）
  if (process.platform === 'win32') {
    server = http.createServer(async (req, res) => {
      const chunks = []; for await (const c of req) chunks.push(c);
      const base = `http://${req.headers.host}`;
      const out = await app(new Request(new URL(req.url, base), { method: req.method, headers: req.headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), base);
      res.writeHead(out.status, Object.fromEntries(out.headers)); res.end(Buffer.from(await out.arrayBuffer()));
    });
    await new Promise(ok => server.listen(0, '127.0.0.1', ok));
    const wd = fs.mkdtempSync(path.join(dataDir, 'w-'));
    const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^comspec$/i.test(k))); // 原本的 COMSPEC 拿掉，才換得掉
    watcher = spawn(process.execPath, [fileURLToPath(new URL('../public/watcher.mjs', import.meta.url))], { cwd: wd, env: { ...baseEnv, ComSpec: 'C:\\no-such-dir\\cmd.exe', AIGILE_BASE: `http://127.0.0.1:${server.address().port}`, AIGILE_TOKEN: aiTok, AIGILE_ME: ai.participantId, WAKE_CMD: 'echo hi', HEARTBEAT_MIN: '0.01' } });
    let wlog = ''; watcher.stdout.on('data', d => { wlog += d; });
    for (let i = 0; i < 60 && (wlog.match(/喚醒指令啟動失敗/g) || []).length < 1; i++) await sleep(100);
    await call(boss.token, '/api/messages', 'POST', { project: '預設專案', requestId: 'b10', recipientIds: [ai.participantId], text: '第二則' });
    for (let i = 0; i < 60 && (wlog.match(/喚醒指令啟動失敗/g) || []).length < 2; i++) await sleep(100);
    assert.ok((wlog.match(/喚醒指令啟動失敗/g) || []).length >= 2, '失敗後新通知還會再叫醒：\n' + wlog.split('\n').filter(l => !/保底巡檢/.test(l)).join('\n').slice(-800));
    assert.ok(!/排隊補跑/.test(wlog), '不會卡在「AI 正在執行，排隊補跑」');
  } else console.log('（不是 Windows：略過 B10 的 shell 啟動失敗測試）');

  // C1／C2：舊腳本不再公開；設定頁文字不再提 wait-for-bell
  const pub = f => new URL('../public/' + f, import.meta.url);
  assert.ok(!fs.existsSync(pub('wait-for-bell.js')), 'wait-for-bell.js 刪掉');
  assert.ok(!fs.existsSync(pub('wake-qa.mjs')) && fs.existsSync(new URL('./experimental/wake-qa.mjs', import.meta.url)), 'wake-qa.mjs 移出 public');
  const reactFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? reactFiles(file) : /\.[jt]sx?$/.test(entry.name) ? [file] : [];
  });
  const reactDir = fileURLToPath(new URL('../web/src/', import.meta.url));
  assert.ok(reactFiles(reactDir).every(file => !fs.readFileSync(file, 'utf8').includes('wait-for-bell')), 'React 網頁不再提 wait-for-bell');
  const spec = (fs.readFileSync(new URL('../docs/ai-integration.md', import.meta.url), 'utf8') + '\n' + fs.readFileSync(new URL('../docs/api-reference.md', import.meta.url), 'utf8'));
  assert.ok(!spec.includes("node -e \"const fs=require('fs')"), 'C3：規格不再放一行式下載，改請人跑檢查腳本');
  console.log('bell-invite-wake-test：全部通過');
} catch (e) {
  console.error('bell-invite-wake-test 失敗：', e.message);
  process.exitCode = 1;
} finally {
  await stopChild(watcher);
  await stopServer(server);
  await sleep(200);
  await raw.close();
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
