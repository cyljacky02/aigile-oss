// Cloudflare Workers 版的啟動檢查：打包 worker.js，用本機 workerd＋模擬的 D1、R2 跑起來，走一遍主要行為。
// 不登入 Cloudflare、不部署；資料放暫存資料夾，不碰 .wrangler。
// 用法：npm ci && node scripts/worker-smoke.mjs
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

let server;
try {
  run(process.execPath, ['scripts/releases.mjs']);
  console.log(wrangler('deploy', '--dry-run', '--outdir', path.join(temp, 'out')).match(/Total Upload:.*/)?.[0]);
  const state = path.join(temp, 'state');
  wrangler('d1', 'execute', 'DB', '--local', '--persist-to', state, '--file', 'src/schema.sql', '--yes');

  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port: p } = s.address(); s.close(() => resolve(p)); }); });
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
  assert.equal((await call(null, '/api/nope')).body.error.code, 'NOT_FOUND');
  assert.equal((await fetch(`${base}/api/health`, { method: 'HEAD' })).status, 404);
  assert.equal((await call(token, '/api/live')).body.error.code, 'LIVE_DISABLED');
  assert.match((await call(null, '/')).text, /data-react/);
  assert.equal((await fetch(`${base}/__scheduled?cron=*%2F10+*+*+*+*`)).status, 200);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.doesNotMatch(log, /\[ERROR\]|Uncaught|500 (GET|POST|PUT)/, log);
  console.log('worker-smoke：全部通過（打包、workerd 啟動、D1、登入、稽核 API、訊息、路由、網頁、排程）');
} finally {
  if (server?.pid) {
    const closed = new Promise(resolve => server.on('close', resolve));
    if (shell) spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f']);
    else try { process.kill(-server.pid, 'SIGTERM'); } catch { /* 已經停了 */ }
    await closed;
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
