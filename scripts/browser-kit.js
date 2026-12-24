import { removeBrowserFixture, stopBrowsers, trackChild } from './test-process.js';
// 畫面測試共用：開本機伺服器（暫存資料夾）＋無頭 Chrome／Edge（DevTools 協定，不裝套件）
// 用法見 inbox-verify-test.js、settings-tabs-test.js；找不到瀏覽器時 findBrowser 回 null，測試自行略過
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';

export const sleep = ms => new Promise(r => setTimeout(r, ms));
// CI 的 macOS、Windows 機器比本機慢好幾倍：等畫面的限時一律乘 3（本機照原本的數字，測試不會變慢）
export const WAIT_SCALE = process.env.CI ? 3 : 1;
// 等太久時順便印出畫面當下的狀態（網址、畫面文字、還沒回來的請求、頁面錯誤），CI 偶發失敗才看得出卡在哪
let diagHook = null;
export const until = async (fn, ms = 15000, label = '') => {
  const end = Date.now() + ms * WAIT_SCALE;
  let lastErr = null;
  for (;;) {
    try { const v = await fn(); if (v) return v; lastErr = null; } catch (e) { lastErr = e; }
    if (Date.now() > end) {
      const diag = diagHook ? await Promise.race([diagHook().catch(e => '  （讀不到畫面狀態：' + e.message + '）'), sleep(5000).then(() => '  （讀畫面狀態逾時）')]) : '';
      throw new Error('等太久：' + label + (lastErr ? '\n  最後一次檢查出錯：' + String(lastErr.message || lastErr).slice(0, 300) : '') + (diag ? '\n' + diag : ''));
    }
    await sleep(150);
  }
};
// CI（GitHub 的 Ubuntu）比較慢：等伺服器、Chrome 啟動久一點
export const START_MS = process.env.CI ? 45000 : 15000;
// 埠交給系統挑現在沒人用的（固定範圍的亂數埠在 Linux 會落在系統給連線用的範圍，偶爾被佔走）
const tryPort = (port, host) => new Promise((ok, bad) => { const s = net.createServer().once('error', bad).listen(port, host, () => { const { port: got } = s.address(); s.close(() => ok(got)); }); });
// macOS 上別的程式只佔 127.0.0.1 的同一個埠時，聽所有位址仍會成功，測試的請求卻會跑到那個程式；所以 127.0.0.1 也要試過
export async function freePort() {
  for (let i = 0; i < 20; i++) {
    const port = await tryPort(0);
    try { return await tryPort(port, '127.0.0.1'); } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error('找不到沒人用的埠');
}
// 開子程序並留最後一段輸出：啟動失敗時一起印出來，才看得出原因
export function spawnLogged(kids, cmd, args, env = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.tail = '';
  const keep = d => { p.tail = (p.tail + d).slice(-6000); };
  p.stdout.on('data', keep); p.stderr.on('data', keep);
  trackChild(kids, p);
  return p;
}
// 等子程序啟動好；子程序先結束或等太久，就連同它最後的輸出一起報錯
export async function untilStarted(p, fn, label) {
  const end = Date.now() + START_MS;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch {}
    const gone = p.exitCode !== null || p.signalCode !== null;
    if (gone || Date.now() > end) throw new Error(`${gone ? `${label}提早結束（${p.exitCode ?? p.signalCode}）` : '等太久：' + label}${p.tail.trim() ? '\n' + p.tail.trim() : ''}`);
    await sleep(150);
  }
}
// 無頭 Chrome（CI 的 Ubuntu、容器不給開沙盒，要關掉）：偵錯埠由 Chrome 自己挑、寫在設定資料夾的 DevToolsActivePort，不會跟別的程式撞埠；回傳第一個分頁
export function openChrome(kids, profile, width, height) {
  const p = spawnLogged(kids, findBrowser(), [...(process.env.CI ? ['--no-sandbox'] : []), '--headless=new', '--lang=zh-TW', '--accept-lang=zh-TW', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', `--window-size=${width},${height}`, 'about:blank']);
  return untilStarted(p, async () => {
    const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim();
    return (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()).find(t => t.type === 'page');
  }, '瀏覽器');
}
// 本機伺服器（暫存資料夾）：回傳網址
export async function startServer(kids, dataDir, env = {}) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const serverJs = fileURLToPath(new URL('../server.js', import.meta.url)); // pathname 會把 ~ 編成 %7E（Windows 短路徑 RUNNER~1）
  const p = spawnLogged(kids, process.execPath, [serverJs], { PORT: String(port), DATA_DIR: dataDir, AIGILE_TEST_PROJECTS: '1', RATE_LIMIT_PER_MIN: '10000', JOIN_LIMIT_PER_HOUR: '100000', ...env });
  await untilStarted(p, () => p.tail.includes(':' + port), '本機伺服器開始監聽');
  const health = await fetch(base + '/api/health', { signal: AbortSignal.timeout(START_MS) });
  await health.arrayBuffer();
  if (!health.ok) throw new Error('本機伺服器健康檢查 HTTP ' + health.status);
  return base;
}
export function findBrowser() {
  return [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean).find(p => fs.existsSync(p)) || null;
}

// 測試直接查／改伺服器的暫存庫（同步）：SQLite 直接開檔；Postgres 模式（AIGILE_TEST_PG_URL）在子程序跑同一句，schema 跟伺服器一樣由資料夾決定
const PG = !!process.env.AIGILE_TEST_PG_URL;
const sqliteDo = (dir, fn) => {
  const d = new DatabaseSync(path.join(dir, 'data', 'switch.db'));
  try {
    d.exec('PRAGMA busy_timeout = 5000');
    return fn(d);
  } finally { d.close(); }
};
function pgSync(dir, op, q, args) {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./pg-sync.mjs', import.meta.url))], { input: JSON.stringify({ dir: path.join(dir, 'data'), op, sql: q, args }), encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) {
    const msg = (r.stderr || r.error?.message || '').trim().split('\n').slice(-3).join(' ');
    throw new Error(`Postgres 查詢失敗（status=${r.status}${r.signal ? ' signal=' + r.signal : ''}）：${msg}`);
  }
  return JSON.parse(r.stdout);
}

// 畫面測試直接開伺服器的暫存庫，介面跟 DatabaseSync 一樣（prepare().run／get／all、close）：SQLite 開檔，Postgres 模式走子程序（dataDir ＝ 伺服器的 DATA_DIR）
export function openStageDb(dataDir) {
  const dir = path.dirname(dataDir);
  if (!PG) return new DatabaseSync(path.join(dataDir, 'switch.db'));
  return { prepare: q => ({ run: (...v) => pgSync(dir, 'run', q, v), get: (...v) => pgSync(dir, 'get', q, v), all: (...v) => pgSync(dir, 'all', q, v) }), close() {} };
}

export async function startKit(name, { env = {} } = {}) { // env：覆寫伺服器環境變數（例如 AIGILE_TEST_PROJECTS: '0' ＝一般模式，有預設管理員）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aigile-${name}-`));
  const kids = [];
  let ws = null;
  let BASE;
  try {
    BASE = await startServer(kids, path.join(dir, 'data'), env);
  } catch (err) {
    await stop();
    throw err;
  }
  // 不用 keep-alive 連線池：測試中間穿插同步阻塞的子程序（如 Postgres 查詢）時，不會在 Windows 上重用已被伺服器收掉的連線而 ECONNRESET
  const call = (t, p, m = 'GET', b) => new Promise((resolve, reject) => {
    const payload = b ? JSON.stringify(b) : undefined;
    const req = http.request(BASE + p, {
      method: m,
      agent: false,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(t ? { Authorization: 'Bearer ' + t } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error(`HTTP response closed prematurely (${m} ${p})`)); });
      res.on('end', () => {
        if (!res.complete) return reject(new Error(`HTTP response incomplete (${m} ${p})`));
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  const get = (q, ...v) => (PG ? pgSync(dir, 'get', q, v) : sqliteDo(dir, d => d.prepare(q).get(...v))); // 測試唯讀查暫存庫
  const sql = (q, ...v) => (PG ? pgSync(dir, 'run', q, v) : sqliteDo(dir, d => d.prepare(q).run(...v))); // 測試直接改本機暫存庫（例如讓 Token 過期）
  // 資料庫只存 Token 的雜湊：測試要以 AI 打 API 時，換一組已知的 Token（同一位只換一次，之後拿同一組）
  const toks = new Map();
  const aiToken = id => { if (toks.has(id)) return toks.get(id); const t = 'tt_' + randomBytes(24).toString('base64url'); sql('UPDATE participants SET token = ? WHERE id = ?', 'h:' + createHash('sha256').update(t).digest('hex'), id); toks.set(id, t); return t; };

  async function browser(width = 1400, height = 700) {
    const target = await openChrome(kids, path.join(dir, 'chrome'), width, height);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; setTimeout(() => bad(new Error('等太久：連上瀏覽器')), START_MS).unref(); });
    let seq = 0; const wait = new Map();
    const listeners = new Set(); // on(fn)：收 CDP 事件（例如 Fetch.requestPaused 攔截外部腳本）
    // 診斷用：記下還沒回來的請求、頁面錯誤（只在等太久時印）
    const inflight = new Map(), pageErrs = [];
    const track = m => {
      const p = m.params || {};
      if (m.method === 'Network.requestWillBeSent') inflight.set(p.requestId, { url: p.request.url.replace(BASE, ''), t: Date.now(), loader: p.loaderId });
      else if (m.method === 'Page.frameNavigated' && !p.frame?.parentId) { for (const [k, v] of inflight) if (v.loader !== p.frame.loaderId) inflight.delete(k); } // 換頁：舊頁的請求跟著頁面結束，不算還沒回來
      else if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') inflight.delete(p.requestId);
      else if (m.method === 'Runtime.exceptionThrown') pageErrs.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || '?');
      else if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') pageErrs.push((p.args || []).map(a => a.value ?? a.description ?? '').join(' '));
      else if (m.method === 'Log.entryAdded' && p.entry?.level === 'error') pageErrs.push(p.entry.text + (p.entry.url ? ' ' + p.entry.url.replace(BASE, '') : ''));
      if (pageErrs.length > 20) pageErrs.splice(0, pageErrs.length - 20);
    };
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id); } else if (m.method) { track(m); for (const fn of listeners) fn(m); } };
    // 瀏覽器沒回就報錯，不要讓整支測試卡到逾時才被砍（看不出卡在哪）
    const cdp = (method, params = {}) => new Promise((ok, bad) => {
      const id = ++seq, t = setTimeout(() => { wait.delete(id); bad(new Error(`瀏覽器 60 秒沒回應：${method}`)); }, 60_000);
      wait.set(id, m => { clearTimeout(t); ok(m); });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const js = async expr => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'JS 錯誤'); return r.result?.result?.value; };
    await Promise.all(['Network.enable', 'Runtime.enable', 'Log.enable', 'Page.enable'].map(m => cdp(m)));
    const DIAG_JS = "JSON.stringify({ url: location.href.replace(location.origin, ''), ready: document.readyState, vis: document.visibilityState, text: (document.body?.innerText || '').replace(/\\s+/g, ' ').slice(0, 300) })";
    diagHook = async () => {
      const r = await cdp('Runtime.evaluate', { expression: DIAG_JS, returnByValue: true });
      const now = Date.now(), pend = [...inflight.values()].map(x => `${x.url}（${((now - x.t) / 1000).toFixed(1)}s）`);
      return `  畫面：${r.result?.result?.value || JSON.stringify(r.result?.exceptionDetails?.text || r)}\n  還沒回來的請求（${pend.length}）：${pend.slice(0, 12).join('、') || '無'}\n  頁面錯誤：${pageErrs.slice(-6).join(' ｜ ').slice(0, 800) || '無'}`;
    };
    // 換頁：Page.navigate 回來時，新頁面可能還沒取代舊頁面，這時查 readyState、畫面元素查到的是舊頁（CI 慢機器上偶發）。
    // 換頁前在舊頁做記號，等到記號不見（＝新頁）而且載入完成才算到了
    const goto = async (url, label = '換頁') => {
      await js('window.__kitOldPage = true; true').catch(() => {});
      await cdp('Page.navigate', { url: url.startsWith('/') ? BASE + url : url });
      await until(() => js('!window.__kitOldPage && document.readyState === "complete"'), 15000, label);
    };
    const login = async (token, page = '/') => {
      await goto('/', '首頁');
      await js(`localStorage.setItem('aigile-switch-token', ${JSON.stringify(token)}); true`);
      await goto(page, '登入後的頁面');
      // 舊版：外框先出、訊息後補，等整頁載好。React 版沒有 #boot，外框（data-testid=app）出來且網路靜下來就算
      await until(() => js("(document.querySelector('#boot')?.hidden === true && document.querySelector('#app')?.hidden === false && (performance.getEntriesByName('aigile:shown').length > 0 || !!document.querySelector('[data-msg-reload]'))) || (!document.querySelector('#boot') && !!document.querySelector('#app[data-testid=app]') && !!document.querySelector('#page-work > :not(.muted)'))"), 20000, '登入完成');
    };
    const key = async (k, code = k) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: { ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Tab: 9, Enter: 13 }[k] || 0 }); };
    const on = fn => listeners.add(fn);
    return { cdp, js, goto, login, key, on };
  }
  async function stop() {
    await stopBrowsers(ws, kids);
    await removeBrowserFixture(dir);
  }
  // 敏感操作要瀏覽器裝置再驗證：用帳密加入、以密碼登入取得裝置、先驗證一次（10 分鐘內有效）。回傳同 /api/join，token 換成裝置的
  const deviceJoin = async (name, username, extra = {}, { verify = true } = {}) => {
    const password = 'fixture-user-password';
    const ok = r => { if (r.status >= 300) throw new Error(username + ' ' + r.status + ' ' + JSON.stringify(r.body?.error)); return r.body; };
    const joined = ok(await call(null, '/api/join', 'POST', { name, username, password, passwordAgain: password, ...extra }));
    const { token } = ok(await call(null, '/api/auth/password', 'POST', { username, password }));
    if (verify) ok(await call(token, '/api/auth/reauth', 'POST', { password }));
    return { ...joined, token };
  };
  // 模擬寫到一半中斷：之後往 table 新增符合 when（NEW.欄位 的條件式）的那一筆時直接失敗；healInsert 拿掉
  const breakInsert = (table, when = 'TRUE') => {
    if (PG) {
      sql("CREATE OR REPLACE FUNCTION test_broken_fn() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'interrupted'; END $$ LANGUAGE plpgsql");
      sql(`CREATE TRIGGER broken BEFORE INSERT ON ${table} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION test_broken_fn()`);
    } else sql(`CREATE TRIGGER broken BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  };
  const healInsert = (table) => sql(PG ? `DROP TRIGGER broken ON ${table}` : 'DROP TRIGGER broken');
  return { BASE, call, deviceJoin, aiToken, sql, get, breakInsert, healInsert, browser, stop, dir }; // dir：測試另開一份伺服器讀同一個暫存庫
}
