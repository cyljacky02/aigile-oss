// 伺服器本體：開資料庫、接 HTTP、送網頁。由 server.js 載入
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './src/core.ts';
import { nodeModelFetch } from './src/node/cloud-fetch.ts'; // 雲端 AI：連線那一層擋雲端 metadata 位址
import { connectPg, describeUrl, openPgDb, pgTarget, testDatabaseFor } from './src/node/db-pg.ts';
import { createLdapsDirectory } from './src/node/directory-ldaps.ts';
import { parseServerArgs, startupLines, SERVER_USAGE, ServerArgError } from './src/node/server-args.ts'; // 埠號與位址（-p／--port、--host、PORT、HOST）
import { holdServerLock } from './src/node/server-lock.ts';
import { createStaticCache, staticResponse, bufferEntry } from './src/node/static-files.ts';
import { dirStorage } from './src/node/storage-dir.ts'; // 專案文件區
import { bindWorkspaceWrites } from './src/node/workspace-write.ts';
import { isHashedAsset, LONG_CACHE as LONG_CACHE_VALUE } from './src/asset-versions.ts';
import { documentStorage } from './src/knowledge/document-storage.ts';
import { createLiveHub } from './src/messages/live.ts'; // 內建即時通道
import { liveRelay } from './src/node/live-relay.ts';
import { PAGE_HEADERS } from './src/security-headers.ts';
import { dbStorage } from './src/storage-db.ts';
import { activateWorkspaceWrites, claimActivationRequested, LOST_ACTIVATION, workspaceSelectionRequested } from './src/projects/workspace-activation.ts';
import { releaseData } from './scripts/release-data.mjs';
import { scriptHashes } from './scripts/script-hashes.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
let PORT, HOST;
try {
  const a = parseServerArgs(process.argv.slice(2), process.env);
  if (a.help) { console.log(SERVER_USAGE); process.exit(0); }
  ({ port: PORT, host: HOST } = a);
} catch (e) {
  if (!(e instanceof ServerArgError)) throw e;
  console.error(`啟動參數不對：${e.message}\n\n${SERVER_USAGE}`);
  process.exit(2);
}
// 唯一的網頁入口是建置後的 React；沒有產物時在開啟資料庫前停止。
const PUBLIC_DIR = path.join(ROOT, 'dist');
if (!fs.existsSync(path.join(PUBLIC_DIR, 'index.html'))) {
  console.error('找不到已建置的網頁 dist/。請先執行 npm ci 和 npm run web:build，再重新啟動。');
  process.exit(1);
}
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

// 資料庫：DATABASE_URL=postgres://…。測試用 AIGILE_TEST_PG_URL（只准本機），每個 DATA_DIR 用自己的資料庫
const legacyProjects = process.env.AIGILE_TEST_PROJECTS === '1'; // 測試才先建兩個專案
const flowNet = ['cloud', 'strict'].includes(process.env.FLOW_NET) ? process.env.FLOW_NET : 'lan';
const flowTestOrigin = legacyProjects ? process.env.FLOW_EXT_TEST_ORIGIN : '';
const claimRequested = claimActivationRequested(process.env);
const workspaceSelection = workspaceSelectionRequested(process.env);
let db;
let claimActivation = null, withinWorkspaceWrite;
try {
  const target = pgTarget(process.env, DATA_DIR), name = `${describeUrl(target.url)}${target.schema ? '，schema ' + target.schema : ''}`;
  if (target.test) await (await import('./src/node/test-database.ts')).createTestDatabase(process.env.AIGILE_TEST_PG_URL, testDatabaseFor(DATA_DIR));
  const refuse = error => { console.error(`\n${error.message}（${name}）。請先關掉它再啟動。\n`); process.exit(1); };
  const lock = await holdServerLock({
    connect: () => connectPg(target.url), schema: target.schema, exclusive: claimRequested,
    onLost: () => { if (claimRequested) claimActivation = LOST_ACTIVATION; }, // 重新拿到鎖之前，次工作區的寫入回 503
    onRefused: refuse,
  }).catch(error => { if (error.code === 'SERVER_LOCKED') refuse(error); throw error; });
  if (lock.others && !process.env.AIGILE_MASTER_KEY) console.warn('⚠ 還有其他伺服器在用同一個資料庫。開好幾台時，每一台都要設同一個 AIGILE_MASTER_KEY。');
  const pgDb = db = await openPgDb(target.url, { legacyProjects, schema: target.schema });
  if (claimRequested) {
    pgDb.exclusive = true;
    await lock.whenHeld(async () => { const record = await activateWorkspaceWrites(pgDb); return () => { claimActivation = record; }; });
    const bound = bindWorkspaceWrites(pgDb, () => claimActivation);
    db = bound.db;
    withinWorkspaceWrite = bound.withinWrite;
  }
  if (!target.test) console.log(`資料庫：Postgres（${name}）`);
} catch (e) {
  // 連不上、升級失敗、資料庫比程式新：印出原因就停，不帶著壞資料啟動
  console.error(`\n${e.message || e.code || e}\n`);
  process.exit(1);
}
// 內建即時通道：LIVE=0 關掉（網頁與 watcher 會退回輪詢）
const live = process.env.LIVE === '0' ? null : await shareLive();
/** 別台伺服器上的人也推得到 */
async function shareLive() {
  const target = pgTarget(process.env, DATA_DIR), relay = liveRelay({ connect: () => connectPg(target.url), schema: target.schema });
  return relay.join(createLiveHub({ maxConnections: Number(process.env.LIVE_MAX_CONNECTIONS) || 500, onChange: relay.changed }));
}
const directory = await createLdapsDirectory(process.env);
const handle = createApp({
  db,
  workspaceDeployment: legacyProjects && !process.env.DATABASE_URL && !claimRequested && !workspaceSelection ? null : {
    selection: workspaceSelection, get claimActivation() { return claimActivation; }, withinWorkspaceWrite,
  },
  live,
  storage: dbStorage(db),
  docStorage: documentStorage(dbStorage(db), dirStorage(path.join(DATA_DIR, 'docs'))), // 資料夾：3.0 以前的文件，和自動產生的主密鑰
  docText: fs.readFileSync(path.join(ROOT, 'docs', 'ai-integration.md'), 'utf8'),
  apiRefText: fs.readFileSync(path.join(ROOT, 'docs', 'api-reference.md'), 'utf8'),
  flowsText: fs.readFileSync(path.join(ROOT, 'docs', 'flows.md'), 'utf8'),
  scriptHashes: scriptHashes(), // 從 public/ 現算
  releases: fs.existsSync(path.join(ROOT, 'generated/releases.json'))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'generated/releases.json'), 'utf8'))
    : releaseData(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
        JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/releases-notes.json'), 'utf8'))),
  config: {
    directory,
    roomCode: process.env.ROOM_CODE,
    accessShadow: process.env.ACCESS_SHADOW, // 1＝新舊權限並行比對，只記錄差異
    openJoin: process.env.OPEN_JOIN, // 沒設＝開放自己註冊；設 0 才關
    defaultAdmin: process.env.AIGILE_TEST_PROJECTS === '1' ? '0' : '1', // 新站自動建預設管理員（測試模式不建，照舊第一位註冊＝管理員）
    adminPassword: process.env.ADMIN_PASSWORD,
    joinLimitPerHour: process.env.JOIN_LIMIT_PER_HOUR, // 每個 IP 每小時最多自己註冊幾個帳號（預設 20）
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY, turnstileSecret: process.env.TURNSTILE_SECRET, // 人機驗證：兩個都設才啟用
    turnstileAfterFails: process.env.TURNSTILE_AFTER_FAILS, turnstileVerifyUrl: process.env.TURNSTILE_VERIFY_URL, // 驗證網址只給測試換成假的
    authFailLimit: process.env.AUTH_FAIL_LIMIT,
    rateLimitPerMin: process.env.RATE_LIMIT_PER_MIN, // 只給本機測試用；正式環境固定每分鐘 120
    aiTokenTtlHours: process.env.AI_TOKEN_TTL_HOURS,
    cloudFetch: nodeModelFetch({ hosted: false }),
    flowNet,
    flowTestOrigin,
    flowFetch: nodeModelFetch({ hosted: flowNet !== 'lan', stream: true }),
    masterKey: process.env.AIGILE_MASTER_KEY, // 雲端 AI 的金鑰加密用；沒設就自動產生，存在 DATA_DIR/docs/_secrets（不在資料庫裡）
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY, vapidPrivateKey: process.env.VAPID_PRIVATE_KEY, vapidSubject: process.env.VAPID_SUBJECT, // 推播通知：兩把金鑰都設才開
    humanTokenTtlHours: process.env.HUMAN_TOKEN_TTL_HOURS,
    fileTtlHours: process.env.FILE_TTL_HOURS,
    fileMaxTotalMb: process.env.FILE_MAX_TOTAL_MB,
    docMaxTotalMb: process.env.DOC_MAX_TOTAL_MB,
    docMaxFileMb: process.env.DOC_MAX_FILE_MB,
    kbMaxTotalChars: process.env.KB_MAX_TOTAL_CHARS,
    kbMaxProjectChunks: process.env.KB_MAX_PROJECT_CHUNKS,
    staleMinutes: process.env.STALE_MINUTES,
    unansweredMinutes: process.env.UNANSWERED_MINUTES,
    teamCacheMs: process.env.TEAM_CACHE_MS,
    tokenWarnHours: process.env.TOKEN_WARN_HOURS,
    cardStaleHours: process.env.CARD_STALE_HOURS,
    boardLimit: process.env.AIGILE_BOARD_LIMIT,
    archiveEveryMs: process.env.ARCHIVE_EVERY_MS,
    peopleCheckMs: process.env.PEOPLE_CHECK_MS, // 測試用：成員在線狀態多久重讀一次（預設 30 秒）
    scheduleHeavyMs: process.env.SCHEDULE_HEAVY_MS,
    updateCheck: process.env.UPDATE_CHECK ?? (process.env.AIGILE_TEST_PROJECTS === '1' ? '0' : undefined), // 管理頁查新版本；設 0 關掉（測試模式不連 GitHub）
    feedbackRepo: process.env.FEEDBACK_REPO,
  },
});

const keyProblem = await handle.checkMasterKey(process.env.AIGILE_MASTER_KEY_RESET === '1');
if (keyProblem) { console.error(`\n${keyProblem}。\n`); process.exit(1); }

// 每 10 分鐘：清除過期文件、Token 到期提醒
const scheduled = opts => handle.runScheduled(opts).catch(e => console.error('scheduled', e));
const scheduleMs = legacyProjects ? Number(process.env.SCHEDULE_EVERY_MS) : 0;
const everyMs = scheduleMs > 0 ? scheduleMs : 10 * 60_000;
scheduled({ force: true, everyMs }); // 啟動那一次全部都做；之後每 10 分鐘的輕工作，重的（逾時提醒、封存）每小時。好幾台時由先搶到的那台做
setInterval(() => scheduled({ everyMs }), everyMs).unref();
if (directory) {
  let checkingDirectory = false;
  const checkDirectory = async () => {
    if (checkingDirectory) return;
    checkingDirectory = true;
    try { await handle.refreshDirectory(); }
    catch { console.error('公司目錄狀態檢查未完成'); }
    finally { checkingDirectory = false; }
  };
  void checkDirectory();
  setInterval(checkDirectory, 60_000).unref();
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.webp': 'image/webp' }; // .json、.webp：說明頁的內容與畫面圖

const loadStatic = createStaticCache(); // gzip＋ETag／304＋Cache-Control
const sendStatic = (res, r) => { res.writeHead(r.status, r.headers); res.end(r.body || undefined); };

// 長快取：網頁裡的 tour.js、style.css、early.js、i18n.js 網址帶內容版本（靜態檔快取算好的 ETag，檔案改了就變）；
// ?v= 等於目前版本的請求快取一年，沒帶或舊版本的照舊每次問（沒變回 304）
const ASSET_FILES = ['/tour.js', '/style.css', '/early.js', '/i18n/i18n.js'];
const assetVersions = () => Object.fromEntries(ASSET_FILES.map(f => { try { return [f, loadStatic(path.join(PUBLIC_DIR, f)).etag.replace(/[^\w-]/g, '').slice(0, 20)]; } catch { return [f, '']; } }));
const LONG_CACHE = { 'Cache-Control': LONG_CACHE_VALUE };

function serveStatic(req, res, pathname, origin, v = null) {
  let rel;
  try { rel = pathname === '/' ? '/index.html' : decodeURIComponent(pathname); } catch { rel = '/'; }
  let file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file.startsWith(PUBLIC_DIR + path.sep) && !path.extname(file) && !fs.existsSync(file)) file = path.join(PUBLIC_DIR, 'index.html'); // /p/平台/訊息（起 /p/<代號>/messages） 等網頁路徑
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile() || path.basename(file) === '_headers') { // _headers 是 Cloudflare 的標頭設定檔，不對外
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const ext = path.extname(file).toLowerCase();
  const base = { ext, reqHeaders: req.headers, method: req.method, extraHeaders: PAGE_HEADERS };
  if (ext === '.html') { // 換上群組名與連結預覽
    return handle.pageHtml(fs.readFileSync(file, 'utf8'), origin, assetVersions()).then(html => sendStatic(res, staticResponse({ ...base, contentType: MIME['.html'], entry: bufferEntry(Buffer.from(html)) })));
  }
  sendStatic(res, staticResponse({ ...base, ...(isHashedAsset(rel) || (v && ASSET_FILES.includes(rel) && v === assetVersions()[rel]) ? { extraHeaders: { ...PAGE_HEADERS, ...LONG_CACHE } } : {}), contentType: MIME[ext] || 'application/octet-stream', entry: loadStatic(file) }));
}

// 公開部署：
// - TRUST_PROXY=1：前面有反向代理（nginx、Caddy、Cloudflare Tunnel…）時才信 X-Forwarded-For／-Proto；沒設就用連線本身的位址（用戶端送的 IP 標頭不算數）
// - APP_URL：對外網址（例 https://team.example.com）；有設就用它組邀請、接入連結，不看 Host 標頭
// - 請求內容超過 MAX_BODY_MB（預設 26，備份匯入的單一文件上限 25 MB）就 413，不整段讀進記憶體
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const APP_ORIGIN = (() => { try { return process.env.APP_URL ? new URL(process.env.APP_URL).origin : null; } catch { console.error('APP_URL 不是合法網址，先不用它'); return null; } })();
const MAX_BODY = (Number(process.env.MAX_BODY_MB) || 26) * 1048576;
const firstOf = v => String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
const sendJson = (res, status, code, message) => { if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: { code, message } })); };

const directoryAuthRoutes = new Set(['/api/auth/directory', '/api/auth/invite', '/api/auth/reauth', '/api/auth/rescue', '/api/me/directory-identity']);
async function receive(req, res, expectContinue = false) {
  try {
    const proto = TRUST_PROXY && /^https?$/.test(firstOf(req.headers['x-forwarded-proto'])) ? firstOf(req.headers['x-forwarded-proto']) : 'http';
    let url;
    try { url = new URL(req.url, `${proto}://${req.headers.host || 'localhost'}`); } catch { return sendJson(res, 400, 'BAD_REQUEST', '網址不合法'); }
    const base = APP_ORIGIN || url.origin;
    if (directory && !directory.allowInsecureHttp && proto !== 'https' && req.method === 'POST') {
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { return sendJson(res, 400, 'BAD_REQUEST', '網址不合法'); }
      if (directoryAuthRoutes.has(pathname)) {
        res.setHeader('Connection', 'close');
        return sendJson(res, 403, 'HTTPS_REQUIRED', '公司登入需要 HTTPS');
      }
    }
    if (!url.pathname.startsWith('/api/') && !['/docs/ai-integration.md', '/docs/api-reference.md'].includes(url.pathname)) return await serveStatic(req, res, url.pathname, base, url.searchParams.get('v'));

    const len = Number(req.headers['content-length'] || 0);
    if (len > MAX_BODY) { req.resume(); return sendJson(res, 413, 'PAYLOAD_TOO_LARGE', '請求內容過大'); }
    if (expectContinue) res.writeContinue();
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) { req.destroy(); return sendJson(res, 413, 'PAYLOAD_TOO_LARGE', '請求內容過大'); }
      chunks.push(c);
    }
    const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
    // 使用者 IP：一律由這裡決定（登入失敗次數、註冊次數、人機驗證都看它）
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const ip = (TRUST_PROXY && (firstOf(req.headers['cf-connecting-ip']) || firstOf(req.headers['x-forwarded-for']))) || req.socket.remoteAddress || 'unknown';
    headers.delete('x-forwarded-for');
    headers.set('cf-connecting-ip', ip);
    const abort = new AbortController();
    res.on('close', () => abort.abort()); // 用戶端斷線：即時通道收掉這條連線
    const request = new Request(url, { method: req.method, headers, body, signal: abort.signal });
    const response = await handle(request, base);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if ((response.headers.get('content-type') || '').startsWith('text/event-stream') && response.body) { // 即時通道：一段一段送，不等結束
      res.flushHeaders?.();
      const reader = response.body.getReader();
      res.on('close', () => reader.cancel().catch(() => {}));
      try { for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); } } catch {}
      return res.end();
    }
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    // 任何意外都只讓這個請求失敗，不讓整個程式當掉
    console.error(`500 ${req.method} ${req.url}`, e);
    try { sendJson(res, 500, 'INTERNAL', '伺服器錯誤'); } catch {}
  }
}
http.createServer(receive).on('checkContinue', (req, res) => { void receive(req, res, true); }).on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `埠號 ${PORT} 已經有程式在用，換一個：npm start -- -p 8080` : e.code === 'EADDRNOTAVAIL' ? `這台電腦沒有 ${HOST} 這個位址，--host 請填這台的 IP 或 0.0.0.0` : `啟動失敗：${e.message}`);
  process.exit(1);
}).listen(PORT, ...(HOST ? [HOST] : []), async function () {
  for (const l of startupLines(this.address().port, HOST)) console.log(l);
  if (process.env.ROOM_CODE) console.log('已啟用群組密碼 (ROOM_CODE)');
  if (!process.env.ADMIN_PASSWORD && process.env.AIGILE_TEST_PROJECTS !== '1') {
    // 只有空站（尚未建立任何人類成員）或預設管理員還沒改帳密時才提醒，已改過帳密的舊站升級重開不再重複警告
    const hasHuman = !!(await db.get("SELECT 1 AS x FROM participants WHERE kind = 'human' AND status != 'deleted' LIMIT 1").catch(() => null));
    const stillDefault = !!(await db.get("SELECT 1 AS x FROM app_settings WHERE key >= 'must_change_cred:' AND key < 'must_change_cred;' LIMIT 1").catch(() => null));
    if (!hasHuman || stillDefault) console.warn('⚠ 沒有設 ADMIN_PASSWORD：新站的管理員帳號密碼是 admin／admin。放到網路上之前一定要先設（例：.env 寫 ADMIN_PASSWORD=你的密碼），否則誰先打開網址誰就拿到管理員。');
  }
  if (!TRUST_PROXY && !process.env.APP_URL) console.log('提示：放在反向代理（nginx、Caddy、Cloudflare Tunnel…）後面時，請設 TRUST_PROXY=1 與 APP_URL=https://你的網址');
});
