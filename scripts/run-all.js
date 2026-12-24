import { killTree } from './test-process.js';
import { listProcesses, pickLeftovers, stopLeftovers } from './sweep-leftovers.js';
// npm test 一次跑完全部測試（scripts/*-test.js 與冒煙測試 smoke.js），最後列出沒過的。
// 預設依 CPU 核心數同時跑幾支（最多 6 支），環境變數 TEST_JOBS=N 可以改；TEST_JOBS=1 依序跑。每支各用自己的暫存家目錄；
//   寫死連接埠的測試（const PORT = 3996 這類）彼此排隊，不會同時跑，其餘並行。CI 用 TEST_JOBS=3。
// 用法：
//   npm test                 全部
//   npm test -- c341 s4      只跑檔名含這些字的
//   npm test -- --no-retry   沒過不自動重跑（預設沒過會重跑一次，重跑過了算通過，另外列為「偶發」）
// 環境變數 TEST_TIMEOUT_SEC：單一測試最多跑幾秒，預設 300；逾時算失敗
// 環境變數 AIGILE_TEST_PG_URL（必填）：測試用的 Postgres，只准本機或 CI 的 postgres 服務，
//   例：AIGILE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/aigile_test npm test
//   每次 runner 使用自己的 schema 前綴，跑完只清這次建立的 schema
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import './card-state-guard.mjs'; // 每支測試（和它起的伺服器）都擋繞過 card-state.js 的狀態寫入
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { connectPg, testSchemaPrefix } from '../src/db-pg.js';
import { TEST_PG_URL } from './test-db.js';
const RUN_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-run-')); // 這次全套專用的暫存資料夾：測試的暫存檔都放這裡，跑完找殘留程序只認這個資料夾（不會停到別人同時在跑的測試）
const BYPASS_REPORT = path.join(RUN_TMP, 'card-state-bypass.txt');
process.env.AIGILE_CARD_STATE_REPORT = BYPASS_REPORT;
const HOME_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-home-')); // 接入檢查會寫 ~/.aigile/，測試用暫存的家目錄
const CODEX_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-codexhome-')); // Codex 版會改 ~/.codex/config.toml，測試用暫存的
const GEMINI_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-geminihome-')); // Antigravity CLI 的 ~/.gemini 也隔離
const COPILOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-copilothome-')); // Copilot CLI 版會改 ~/.copilot/mcp-config.json，也隔離

// Node 22.13–22.17 要加這個參數，測試才能直接 import src/ 的 .ts（伺服器自己有 src/ts-loader.js）
if (!process.features.typescript) process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS} --experimental-strip-types`;

const dir = fileURLToPath(new URL('.', import.meta.url));
const filters = process.argv.slice(2).filter(a => !a.startsWith('-'));
const TIMEOUT_MS = (Number(process.env.TEST_TIMEOUT_SEC) || 300) * 1000;
const JOBS = Math.max(1, Math.floor(Number(process.env.TEST_JOBS)) || Math.min(6, Math.floor(os.availableParallelism() * 0.6)));
const NO_RETRY = process.argv.includes('--no-retry'); // 要看第一次就失敗的真實狀況時用
const files = fs.readdirSync(dir).filter(f => /-test\.js$/.test(f) || f === 'smoke.js').sort()
  .filter(f => !filters.length || filters.some(k => f.includes(k)));
if (!files.length) { console.error(`沒有符合「${filters.join(' ')}」的測試`); process.exit(1); }

// run-all 自己與它開過的每支測試（PID → 開始、結束時間），全套跑完用來核對殘留程序是不是這次開的
const roots = new Map([[process.pid, [{ at: Date.now() - process.uptime() * 1000, f: 'run-all' }]]]);
// 寫死連接埠的測試（同一個埠號只能一支用）；並行時它們共用一把鎖
const usesFixedPort = f => /(?:const|let)\s+PORT\s*=\s*\d{4,5}|\.listen\(\s*\d{4,5}/.test(fs.readFileSync(path.join(dir, f), 'utf8'));
let jobSeq = 0;
const homesFor = () => { // 並行時每次執行各用一組家目錄；依序跑維持原本共用的
  if (JOBS === 1) return { home: HOME_TMP, codex: CODEX_TMP, gemini: GEMINI_TMP, copilot: COPILOT_TMP };
  const base = path.join(RUN_TMP, 'homes-' + ++jobSeq);
  const mk = n => { const d = path.join(base, n); fs.mkdirSync(d, { recursive: true }); return d; };
  return { home: process.env.AIGILE_HOME || mk('aigile'), codex: mk('codex'), gemini: mk('gemini'), copilot: mk('copilot') };
};
const run = f => new Promise(resolve => {
  const started = Date.now();
  const h = homesFor();
  let out = '', timedOut = false;
  const p = spawn(process.execPath, [...(f === 'scripts/recommend-test.js' ? ['--experimental-strip-types'] : []), f], { cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, AIGILE_TEST_PG_RUN_ID: RUN_TMP, TEMP: RUN_TMP, TMP: RUN_TMP, TMPDIR: RUN_TMP, FORCE_COLOR: '0', AIGILE_HOME: process.env.AIGILE_HOME || h.home, AIGILE_TEST_CODEX_HOME: h.codex, CODEX_HOME: h.codex, COPILOT_HOME: h.copilot, AIGILE_TEST_COPILOT_HOME: h.copilot, AIGILE_TEST_GEMINI_HOME: h.gemini, AIGILE_GEMINI_HOME: h.gemini, AIGILE_CODEX_BIN: fileURLToPath(new URL('./fake-codex.mjs', import.meta.url)), AIGILE_ANTIGRAVITY_BIN: fileURLToPath(new URL('./fake-antigravity.mjs', import.meta.url)) } });
  const root = { at: started, f: f.replace(/^scripts\//, '') };
  if (p.pid) roots.set(p.pid, [...(roots.get(p.pid) || []), root]);
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  const timer = setTimeout(() => { timedOut = true; killTree(p); }, TIMEOUT_MS);
  p.on('close', code => { root.end = Date.now(); clearTimeout(timer); resolve({ f, ok: code === 0 && !timedOut, code, timedOut, sec: ((Date.now() - started) / 1000).toFixed(1), out }); });
});

// 子 runner 或其他平行測試各有自己的命名空間
async function dropTestSchemas() {
  const c = await connectPg(TEST_PG_URL);
  try {
    const { rows } = await c.query('SELECT nspname FROM pg_namespace WHERE nspname ~ $1', [`^${testSchemaPrefix(RUN_TMP)}[0-9a-f]{20}$`]);
    for (const r of rows) await c.query(`DROP SCHEMA "${r.nspname}" CASCADE`);
  } finally { await c.end(); }
}
const SLOW_FIRST = ['codex-hardening-test.js', 'user-text-i18n-ui-test.js', 'user-text-exact-i18n-ui-test.js', 'migration-safety-test.js', 'launcher-stop-ui-test.js', 'sqlite-to-pg-test.js', 'flow-v2-test.js', 'read-cost-cards-test.js', 'server-lock-test.js', 'wait-no-exit-test.js', 'codex-reliability-test.js', 'launcher-machine-test.js']; // 2026-12-23 CI 最慢的幾支
const failed = [], flaky = [], skippedBrowser = [];
const t0 = Date.now();
async function one(f) {
  let r = await run('scripts/' + f);
  const last = r.out.trim().split('\n').pop() || '';
  // 沒過先自動重跑一次；重跑過了算通過，但另外列為「偶發」，才看得出哪些是時好時壞
  let retried = null;
  if (!r.ok && !NO_RETRY) { retried = r; r = await run('scripts/' + f); }
  const shown = retried || r, flake = retried && r.ok;
  if (r.ok && /(?:找不到\s*Chrome|Chrome or Edge required|browser unavailable|略過(?:畫面)?（找不到|略過：)/i.test(r.out)) skippedBrowser.push(f);
  console.log(`${r.ok ? (flake ? '⟳' : '✓') : '✗'} ${f.padEnd(28)} ${shown.sec.padStart(6)}s  ${r.ok && !flake ? last.slice(0, 80) : shown.timedOut ? `逾時（${TIMEOUT_MS / 1000} 秒）` : `exit ${shown.code}`}${flake ? `　→ 重跑通過（${r.sec}s），偶發` : ''}`);
  if (!r.ok || flake) console.log(shown.out.trim().split('\n').slice(-20).map(l => '    ' + l).join('\n'));
  if (flake) flaky.push(f); else if (!r.ok) failed.push(f);
}
// 慢的先跑（並行時才有差：最後不會剩一支很久的獨自拖尾）；寫死埠的排隊
const portLock = { tail: Promise.resolve() };
const oneLocked = f => {
  if (JOBS === 1 || !usesFixedPort(f)) return one(f);
  const turn = portLock.tail.then(() => one(f));
  portLock.tail = turn.catch(() => {});
  return turn;
};
const queue = [...files];
if (JOBS > 1) { const first = new Set(SLOW_FIRST); queue.sort((a, b) => first.has(b) - first.has(a)); }
await Promise.all(Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
  while (queue.length) await oneLocked(queue.shift());
}));
const bypass = fs.existsSync(BYPASS_REPORT) ? [...new Set(fs.readFileSync(BYPASS_REPORT, 'utf8').trim().split('\n'))] : [];
for (const line of bypass) console.log(`  ✗ ${line}`);
const left = await sweepLeftovers(t0);
console.log(`\n${files.length - failed.length}/${files.length} 通過，共 ${((Date.now() - t0) / 1000).toFixed(0)} 秒${skippedBrowser.length ? `；略過 ${skippedBrowser.length} 支畫面測試（找不到 Chrome／Edge）` : ''}${failed.length ? `；沒過：${failed.join('、')}` : ''}${flaky.length ? `；偶發（重跑才過）：${flaky.join('、')}` : ''}${left}`);
await dropTestSchemas();
if (flaky.length && process.env.AIGILE_FLAKY_REPORT) fs.writeFileSync(process.env.AIGILE_FLAKY_REPORT, flaky.join('\n')); // 給 test-all.js 在最後列出
process.exitCode = failed.length || bypass.length ? 1 : 0;

// 全套期間開出來卻沒關掉的程序：從程序樹核對得出是這次全套開的才用 PID 停掉，停完再確認；
// 對不上來源、但指令帶這次暫存資料夾的只列出不停（可能是別人同時在跑的東西）
async function sweepLeftovers(since) {
  const list = listProcesses();
  try {
    if (!list) { console.log(`  ⚠ 讀不到程序清單（${listProcesses.error}），沒檢查殘留程序`); return ''; }
    const { owned, unsure } = pickLeftovers(list, { since, roots, tmp: RUN_TMP });
    for (const p of owned) console.log(`  ⚠ ${p.f} 留下程序 ${p.pid}：${p.cmd.slice(0, 120)}`);
    for (const p of unsure) console.log(`  ? 對不上來源的程序 ${p.pid}${p.f ? `（父程序已結束，可能是 ${p.f} 的）` : ''}（沒停）：${p.cmd.slice(0, 120)}`);
    const { stopped, skipped, failed: stuck } = stopLeftovers(owned);
    for (const p of skipped) console.log(`  ? 程序 ${p.pid} 要停時 PID 已換成別的程序（沒停）`);
    for (const p of stuck) console.log(`  ✗ 停不掉程序 ${p.pid}（${p.why}）`);
    return [owned.length && `；測試留下的程序 ${owned.length} 個（已停 ${stopped.length}${skipped.length ? `、PID 已換人沒停 ${skipped.length}` : ''}${stuck.length ? `、停不掉 ${stuck.length}` : ''}）`, unsure.length && `；對不上來源的程序 ${unsure.length} 個（只列出）`].filter(Boolean).join('');
  } finally {
    try { fs.rmSync(RUN_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
}
