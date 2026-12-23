// Cloudflare Workers 版的啟動檢查：打包 worker.js，用本機 workerd＋模擬的 D1、R2 跑起來，走一遍主要行為。
// 不登入 Cloudflare、不部署。模擬的資料放暫存資料夾，不動 npm run cf:dev 用的那份；會重新產生 generated/ 與 dist/。
// 用法：npm ci && node scripts/worker-smoke.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { freePort } from './browser-kit.js';
import { d1Steps } from './migrate.js';
import { damage, describe, RELEASED, seed, snapshot } from './migration-safety.mjs';
import { listMigrations } from '../src/migrations.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-worker-smoke-'));
const shell = process.platform === 'win32';
const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' };
const run = (command, args) => {
  const r = spawnSync(command, args, { cwd: ROOT, env, shell, encoding: 'utf8' });
  assert.equal(r.status, 0, `${command} ${args.join(' ')}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
const wrangler = (...args) => run('npx', ['--yes', 'wrangler@4', ...args]);

// 有資料的 2.1.0 在 D1 上升級：重建資料表的範例不弄丟資料，2.1.0 之後的升級檔都跑得過（逐欄比對在 migration-safety-test）
async function upgradeD1() {
  const file = name => fs.readFileSync(path.join(ROOT, name), 'utf8');
  const all = listMigrations(path.join(ROOT, 'migrations')), released = all.filter(({ name }) => name <= RELEASED);
  const v2 = file('scripts/fixtures/schema-v2.1.0.sql'), twin = new DatabaseSync(':memory:');
  twin.exec(v2);
  const tables = describe(twin);
  const site = async name => {
    const input = path.join(temp, `${name}.sql`);
    const execute = (sql, ...args) => { fs.writeFileSync(input, sql); return wrangler('d1', 'execute', 'DB', '--local', '--persist-to', path.join(temp, name), '--yes', '--file', input, ...args); };
    const upgrade = (applied, files, schema) => { for (const { sql } of d1Steps({ fresh: !applied, applied: applied ?? [], files, schema }).steps) execute(sql); };
    upgrade(null, released, v2);
    execute(seed(tables, new Map()).join(';\n'));
    // 一次讀完全部的表：每次呼叫 wrangler 要好幾秒
    const read = async () => {
      const queries = [];
      await snapshot(tables, async sql => { queries.push(sql); return []; });
      const results = JSON.parse(execute(queries.join(';\n'), '--json'));
      return new Map([...tables].map(([table, { columns }], index) => [table, { columns: columns.map(({ name }) => name), rows: results[index].results }]));
    };
    return { upgrade, read };
  };
  const names = released.map(({ name }) => name);
  const rebuilt = await site('rebuild'), before = await rebuilt.read();
  assert.ok([...before.values()].every(({ rows }) => rows.length >= 4), '每張表都有資料');
  const examples = ['messages', 'cards'].map((table, index) => ({ name: `05${index + 2}_rebuild_${table}.sql`, sql: file(`scripts/fixtures/rebuild-${table}.sql`) }));
  rebuilt.upgrade(names, [...released, ...examples], v2);
  assert.deepEqual(damage(before, await rebuilt.read()), []);
  if (all.length > released.length) (await site('newer')).upgrade(names, all, file('src/schema.sql'));
}

let server;
try {
  run(process.execPath, ['scripts/releases.mjs']);
  console.log(wrangler('deploy', '--dry-run', '--outdir', path.join(temp, 'out')).match(/Total Upload:.*/)?.[0]);
  const state = path.join(temp, 'state');
  wrangler('d1', 'execute', 'DB', '--local', '--persist-to', state, '--file', 'src/schema.sql', '--yes');

  await upgradeD1();

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  server = spawn('npx', ['--yes', 'wrangler@4', 'dev', '--local', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', state, '--test-scheduled', '--var', 'ADMIN_PASSWORD:smoke-first-1'],
    { cwd: ROOT, env, shell, detached: !shell, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; for (const s of [server.stdout, server.stderr]) s.on('data', d => { log += d; });
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/health`).then(r => r.ok, () => false)) break;
    assert.ok(i < 240 && server.exitCode === null, `Worker 沒有啟動\n${log}`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }

  const call = async (token, p, method = 'GET', body) => {
    const r = await fetch(base + p, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* 網頁 */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };

  // 登入、第一次改帳密、建工作內容
  const first = ok(await call(null, '/api/auth/password', 'POST', { username: 'admin', password: 'smoke-first-1' })).token;
  assert.equal((await call(first, '/api/audit-log')).body.error.code, 'MUST_CHANGE_CREDENTIALS');
  const changed = ok(await call(first, '/api/me/password', 'PUT', { username: 'smoke', newPassword: 'smoke-second-1', newPasswordAgain: 'smoke-second-1', currentPassword: 'smoke-first-1' }));
  const token = changed.token || first, me = ok(await call(token, '/api/me')).participantId;
  const other = ok(await call(null, '/api/join', 'POST', { name: 'Member' }), 201);
  ok(await call(token, '/api/auth/reauth', 'POST', { password: 'smoke-second-1' }));
  ok(await call(token, `/api/participants/${other.participant.participantId}/workspace-role`, 'PUT', { role: 'admin' }));

  // TypeScript＋Hono 的 API：讀 D1、驗證參數、權限
  const audit = await call(token, `/api/audit-log?action=workspace.admin_role&actorId=${me}&limit=1`);
  assert.deepEqual(ok(audit).items.map(({ actorId, targetId }) => [actorId, targetId]), [[me, other.participant.participantId]]);
  assert.equal(audit.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(audit.headers.get('cache-control'), 'no-store');
  assert.deepEqual([(await call(token, '/api/audit-log?from=nope')).status, (await call(null, '/api/audit-log')).status], [400, 401]);

  // JavaScript 的 API、路由規則、網頁、排程
  const project = ok(await call(token, '/api/projects')).items[0].id;
  ok(await call(token, '/api/messages', 'POST', { text: 'from workerd', requestId: 'smoke-1', project, recipientIds: [] }), 201);
  assert.ok(ok(await call(token, '/api/messages?limit=5')).items.some(m => m.text === 'from workerd'));
  // 寫入時用 RETURNING 拿回資料：D1 的 batch 要回傳資料列
  const card = ok(await call(token, '/api/cards', 'POST', { requestId: 'smoke-2', project, type: '工作', title: 'from workerd' }), 201);
  const { noteId, notes } = ok(await call(token, `/api/cards/${card.cardId}/notes`, 'POST', { text: 'note' }));
  assert.ok(Number.isInteger(noteId) && notes.some(n => n.text === 'note'), JSON.stringify({ noteId, notes }));
  // 第 2 組 TypeScript 模組：刪除復原、介紹、申請加入、強制停止（詳細內容在各自的 *-contract-test）
  const sent = ok(await call(token, '/api/messages', 'POST', { text: 'recover me', requestId: 'smoke-3', project, recipientIds: [] }), 201).messageId;
  assert.equal(ok(await call(token, `/api/messages/${sent}`, 'DELETE')).message.text, '');
  assert.equal(ok(await call(token, `/api/messages/${sent}/restore`, 'POST', {})).message.text, 'recover me');
  ok(await call(token, `/api/participants/${me}/intro`, 'PATCH', { edits: [{ field: 'skills', value: 'D1' }] }));
  assert.equal(ok(await call(token, '/api/me/intro')).fields[0].value, 'D1');
  const applied = ok(await call(other.token, `/api/projects/${project}/join-requests`, 'POST', { note: 'hi' }));
  assert.equal(ok(await call(token, '/api/join-requests')).items[0].id, applied.id);
  assert.equal(ok(await call(token, `/api/join-requests/${applied.id}/approve`, 'POST', { role: 'QA', readOnly: true })).status, 'approved');
  const bot = ok(await call(token, '/api/my-ais', 'POST', { projects: [project], roleKey: 'PG', role: 'PG', name: 'Bot', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' }), 201).participantId;
  assert.equal(ok(await call(token, `/api/my-ais/${bot}/force-stop`, 'POST', {})).forceStop.byName, '管理員');
  assert.equal(ok(await call(token, `/api/my-ais/${bot}/resume`, 'POST', {})).forceStop.state, null);
  const wrong = []; for (let i = 0; i < 5; i++) wrong.push((await call(null, '/api/auth/password', 'POST', { username: 'nobody', password: 'wrong-pass-1' })).status);
  assert.deepEqual(wrong, [400, 400, 400, 400, 429], '輸錯次數有算到');
  assert.equal((await call(null, '/api/nope')).body.error.code, 'NOT_FOUND');
  assert.equal((await fetch(`${base}/api/health`, { method: 'HEAD' })).status, 404);
  assert.equal((await call(token, '/api/live')).body.error.code, 'LIVE_DISABLED');
  assert.match((await call(null, '/')).text, /data-react/);
  assert.equal((await fetch(`${base}/__scheduled?cron=*%2F10+*+*+*+*`)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.doesNotMatch(log, /\[ERROR\]|Uncaught|500 (GET|POST|PUT)/, log);
  console.log('worker-smoke：全部通過（打包、workerd 啟動、D1、D1 升級、登入、稽核 API、訊息、RETURNING 寫入、訊息復原、介紹、申請加入、強制停止、路由、網頁、排程）');
} finally {
  if (server?.pid) {
    const closed = new Promise(resolve => server.on('close', resolve));
    if (shell) spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f']);
    else try { process.kill(-server.pid, 'SIGTERM'); } catch { /* 已經停了 */ }
    await closed;
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
