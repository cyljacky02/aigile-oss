// 叫醒次數：等待腳本、watcher 回報 POST /api/me/wake，團隊狀態顯示「今天叫醒 N 次」
// 1. 準備一位人類和他的 AI，都還沒回報過
// 2. API：從沒回報＝null、人類 403、沒登入 401、AI 每呼叫一次加一、換日（台灣時間）從 1 重算
// 3. 等待腳本：PENDING、TIMEOUT 各算一次；UNAUTHORIZED、CONFIG_ERROR 不算；平台連不上照常結束
// 4. watcher：WAKE_CMD 是 echo（只寫門鈴）不算；真的執行喚醒指令才算
// 5. 腳本雜湊：watcher-env 給的雜湊等於改過的 watcher.mjs、aigile-wait.mjs
// 本機暫存資料庫與本機伺服器，不連任何站。用法：node scripts/wake-count-test.js
import { stopChild } from './test-process.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startServer, sleep } from './browser-kit.js';
import { scriptHashes } from './script-hashes.mjs';
import { openTestDb } from './test-db.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-wake-'));
const hash = t => 'h:' + createHash('sha256').update(t).digest('hex');
const tok = () => 'tt_' + randomBytes(24).toString('base64url');
const kids = [];

try {
  // ---------- 1. 準備 ----------
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir);
  const HUMAN = tok(), AI = tok(), ts = new Date().toISOString(), exp = Date.now() + 7 * 86400_000;
  const db = await openTestDb(path.join(dataDir, 'switch.db'));
  await db.run(`INSERT INTO participants (id, kind, name, role, code, token, token_expires_at, created_at, updated_at, last_seen_at, projects, is_admin)
    VALUES ('p_old_h', 'human', '林志明', 'PO', 'AAAA', ?, ?, ?, ?, 0, '預設專案', 1)`, hash(HUMAN), exp, ts, ts);
  await db.run(`INSERT INTO participants (id, kind, name, role, role_key, code, owner_id, duties, style, autonomy, must_confirm, handoff, token, token_expires_at, created_at, updated_at, projects)
    VALUES ('p_old_ai', 'ai', '林志明的程式開發', '程式開發', 'PG', 'BBBB', 'p_old_h', 'x', 'x', 'x', 'x', 'x', ?, ?, ?, ?, '預設專案')`, hash(AI), exp, ts, ts);
  const BASE = await startServer(kids, dataDir, { TEAM_CACHE_MS: '0' });
  const call = async (t, p, method = 'GET', body) => { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(t ? { Authorization: 'Bearer ' + t } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const me = await call(HUMAN, '/api/me');
  assert.equal(me.status, 200, '人類登得進來');
  assert.equal(me.body.name || me.body.participant?.name, '林志明', '資料保留');
  assert.equal((await call(AI, '/api/me')).status, 200, 'AI Token 能用');
  const mine = async () => (await call(HUMAN, '/api/team-status')).body.members.find(m => m.participantId === 'p_old_ai');
  const human = async () => (await call(HUMAN, '/api/team-status')).body.members.find(m => m.participantId === 'p_old_h');

  // ---------- 3. API ----------
  let m = await mine();
  assert.ok(m, '團隊狀態有 AI');
  assert.equal(m.wakesToday, null, '從沒回報 → wakesToday null（畫面不顯示）');
  assert.equal(m.lastWakeAt, null);
  assert.equal((await human()).wakesToday, null, '人類不算');
  const h403 = await call(HUMAN, '/api/me/wake', 'POST');
  assert.equal(h403.status, 403, '人類呼叫 403');
  assert.equal(h403.body.error?.code, 'FORBIDDEN');
  assert.equal((await call(null, '/api/me/wake', 'POST')).status, 401, '沒登入 401');
  let r = await call(AI, '/api/me/wake', 'POST');
  assert.equal(r.status, 200); assert.equal(r.body.wakesToday, 1);
  r = await call(AI, '/api/me/wake', 'POST');
  assert.equal(r.body.wakesToday, 2);
  m = await mine();
  assert.equal(m.wakesToday, 2, '團隊狀態看得到');
  assert.ok(Date.now() - Date.parse(m.lastWakeAt) < 10_000, '最近一次時間');

  // ---------- 4. 等待腳本 ----------
  const work = path.join(tmp, 'work'), dir = path.join(work, '.aigile', 'T');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.token'), AI);
  const runWait = (args = [], env = {}) => new Promise(res => {
    const p = spawn(process.execPath, [path.join(ROOT, 'public', 'aigile-wait.mjs'), '--agent', 'T', ...args], { cwd: work, env: { ...process.env, AIGILE_BASE: BASE, AIGILE_TOKEN: '', AIGILE_TOKEN_FILE: '', ...env }, stdio: 'pipe' });
    let out = ''; p.stdout.on('data', d => { out += d; });
    p.on('exit', code => res({ code, last: out.trim().split('\n').pop() }));
  });
  r = await runWait(['--exit-on-timeout', '--max-min=0.02']);
  assert.deepEqual([r.last, r.code], ['TIMEOUT', 10]);
  assert.equal((await mine()).wakesToday, 3, 'TIMEOUT 算一次');
  assert.equal((await call(HUMAN, '/api/messages', 'POST', { project: '預設專案', requestId: 'p1', text: '請看一下', recipientIds: ['p_old_ai'] })).status, 201, '能發文');
  r = await runWait();
  assert.deepEqual([r.last, r.code], ['PENDING 1', 0]);
  assert.equal((await mine()).wakesToday, 4, 'PENDING 算一次');
  const bad = path.join(dir, 'bad.token'); fs.writeFileSync(bad, 'bad');
  r = await runWait([], { AIGILE_TOKEN_FILE: bad });
  assert.deepEqual([r.last, r.code], ['UNAUTHORIZED', 20]);
  r = await runWait([], { AIGILE_BASE: '' });
  assert.deepEqual([r.last, r.code], ['CONFIG_ERROR', 40]);
  assert.equal((await mine()).wakesToday, 4, '錯誤結束不算');
  r = await runWait(['--exit-on-timeout', '--max-min=0.02'], { AIGILE_BASE: 'http://127.0.0.1:9' });
  assert.deepEqual([r.last, r.code], ['TIMEOUT', 10], '回報失敗（舊平台或斷線）照常結束');

  // ---------- 5. watcher ----------
  const startWatcher = wake => {
    const w = spawn(process.execPath, [path.join(ROOT, 'public', 'watcher.mjs')], { cwd: work, stdio: 'pipe', env: { ...process.env, AIGILE_BASE: BASE, AIGILE_ME: 'p_old_ai', AIGILE_TOKEN: '', AIGILE_TOKEN_FILE: path.join(dir, '.token'), WAKE_CMD: wake, HEARTBEAT_MIN: '60', SUPABASE_URL: '', SUPABASE_KEY: '' } });
    let log = ''; w.stdout.on('data', d => { log += d; }); w.stderr.on('data', d => { log += d; });
    kids.push(w);
    return { w, log: () => log };
  };
  const waitLog = async (x, s) => { for (let i = 0; i < 150 && !x.log().includes(s); i++) await sleep(100); assert.ok(x.log().includes(s), `watcher 日誌沒有「${s}」：${x.log().slice(-400)}`); };
  let x = startWatcher('echo bell');
  await waitLog(x, '喚醒指令結束');
  await sleep(500);
  assert.equal((await mine()).wakesToday, 4, 'echo（只寫門鈴）不算');
  x.w.kill(); await sleep(300);
  x = startWatcher(`"${process.execPath}" -e ""`);
  await waitLog(x, '喚醒指令結束');
  for (let i = 0; i < 30 && (await mine()).wakesToday !== 5; i++) await sleep(100);
  assert.equal((await mine()).wakesToday, 5, '真的執行喚醒指令算一次');
  x.w.kill();

  // ---------- 6. 換日（台灣時間）：資料庫裡是昨天 → 團隊狀態 0、下一次從 1 重算 ----------
  await db.run("UPDATE participants SET wake_day = '2000-01-01', last_seen_at = ? WHERE id = 'p_old_ai'", Date.now() + 60_000);
  await db.close();
  assert.equal((await call(HUMAN, '/api/my-ais/p_old_ai', 'PATCH', { duties: 'y' })).status, 200, '讓平台重讀成員表（直接改資料庫有快取）');
  m = await mine();
  assert.equal(m.wakesToday, 0, '回報過但今天還沒＝0（畫面寫「今天還沒叫醒」）');
  assert.ok(m.lastWakeAt, '最近一次時間保留');
  r = await call(AI, '/api/me/wake', 'POST');
  assert.equal(r.body.wakesToday, 1, '換日從 1 開始');
  assert.equal((await mine()).wakesToday, 1);

  // ---------- 7. 腳本雜湊：AI 下載後核對的是改過的檔 ----------
  const h = scriptHashes(), wenv = (await call(AI, '/api/me/watcher-env')).body;
  for (const f of ['watcher.mjs', 'aigile-wait.mjs']) {
    assert.equal(wenv.files[f], createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'public', f))).digest('hex'), `watcher-env 的 ${f} 雜湊等於檔案內容`);
    assert.equal(wenv.files[f], h[f]);
  }
  assert.ok(fs.readFileSync(path.join(ROOT, 'public/aigile-wait.mjs'), 'utf8').includes('/api/me/wake') && fs.readFileSync(path.join(ROOT, 'public/watcher.mjs'), 'utf8').includes('/api/me/wake'), '兩支腳本都會回報');

  // ---------- 8. 畫面：英文字典、偏多門檻 ----------
  const app = fs.readFileSync(path.join(ROOT, 'web/src/features/settings/components/team-row.tsx'), 'utf8'), en = fs.readFileSync(path.join(ROOT, 'public/i18n/en.js'), 'utf8');
  assert.match(app, /wakes > 15\s*\?/, '超過 15 次標「次數偏多」');
  for (const k of ['今天還沒叫醒', '今天叫醒 {0} 次', '最近一次 {0}', '⚠ 次數偏多']) assert.ok(en.includes(`"${k}":`), `英文字典有「${k}」`);
  console.log('wake-count-test：全部通過');
} catch (e) {
  console.error('wake-count-test 失敗：', e.stack || e.message);
  process.exitCode = 1;
} finally {
  await Promise.all(kids.map(stopChild));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
