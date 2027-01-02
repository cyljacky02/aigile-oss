// Postgres 的獨占：PROJECT_CLAIM_WRITES=1 的伺服器確定只有自己在用資料庫才寫次工作區；鎖的連線斷掉就先擋下，拿回來再繼續。
// 用真的 server.js 跑，資料庫連線由 Postgres 端切斷。
import './test-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { adminSession } from './test-admin.js';
import { connectPg } from '../src/node/db-pg.ts';
import { holdServerLock } from '../src/node/server-lock.ts';
import { openTestDb, testDbUrl } from './test-db.js';
import { until } from './browser-kit.js';
import { listeningAt, stopChild } from './test-process.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-server-lock-')), kids = [];
const TEST_PG_URL = testDbUrl(path.join(dir, 'switch.db')); // 鎖是每個資料庫各自的
await (await openTestDb(path.join(dir, 'switch.db'))).close();
const pg = await connectPg(TEST_PG_URL);
const holders = async () => (await pg.query(`SELECT pid, mode FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid::bigint = 764139
  AND objid::bigint = hashtext($1)::bigint & 4294967295`, ['public'])).rows;

/** 回傳 { base } 或 { failed: 輸出 } */
async function start(env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, AIGILE_TEST_PROJECTS: '1', RATE_LIMIT_PER_MIN: '10000', ...env } });
  kids.push(child);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
  await until(() => listeningAt(output) || child.exitCode !== null, 15000, '伺服器啟動或結束');
  return child.exitCode === null ? { base: listeningAt(output), child, output: () => output } : { failed: output };
}
const claims = { PROJECT_CLAIM_WRITES: '1', WORKSPACE_SELECTION: '1' };

try {
  // 有一般伺服器在跑：不能獨占
  const plain = await start();
  assert.ok(plain.base, plain.failed);
  const refused = await start(claims);
  assert.match(refused.failed ?? '', /還有其他伺服器在用這個資料庫/);
  // 兩個一般伺服器可以同時開，後開的會提醒
  const second = await start();
  assert.match(second.output?.() ?? second.failed, /每一台都要設同一個 AIGILE_MASTER_KEY/);
  await stopChild(second.child);
  await stopChild(plain.child);
  await until(async () => !(await holders()).length, 5000, '關掉後鎖要放掉');

  const owner = await start(claims);
  assert.ok(owner.base, owner.failed);
  assert.match((await start()).failed ?? '', /另一個伺服器正在獨占/);
  const call = async (token, url, method = 'GET', body, workspace) => {
    const response = await fetch(owner.base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(workspace ? { 'X-Aigile-Workspace': workspace } : {}) }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const admin = await adminSession(call, (await call(null, '/api/join', 'POST', { name: 'Admin' })).body.token);
  const workspace = await call(admin.token, '/api/workspaces', 'POST', { name: 'Second' });
  assert.equal(workspace.status, 201, JSON.stringify(workspace.body));
  const save = () => call(admin.token, '/api/workspace/settings', 'PUT', { createProjects: 'members' }, workspace.body.id);
  assert.equal((await save()).status, 200);
  const state = async () => (await call(null, '/api/health')).body.workspaceWrites.claimActivation;
  assert.equal(await state(), 'active');

  // 鎖的連線被切斷：先擋下寫入，拿回鎖之後自動恢復
  const [lock] = await holders();
  assert.equal(lock.mode, 'ExclusiveLock');
  await pg.query('SELECT pg_terminate_backend($1)', [lock.pid]);
  await until(async () => (await state()) === 'inactive', 5000, '斷線後停用');
  const blocked = await save();
  assert.deepEqual([blocked.status, blocked.body.error?.code], [503, 'CLAIMS_REACTIVATION_REQUIRED']);
  await until(async () => (await state()) === 'active', 10000, '拿回鎖後恢復');
  assert.equal((await save()).status, 200);
  assert.notEqual((await holders())[0].pid, lock.pid);

  // 以下直接用 holdServerLock，經過一個可以動手腳的轉接，模擬防火牆和負載平衡
  const target = new URL(TEST_PG_URL), links = [];
  const relay = net.createServer(client => {
    const link = { client, server: net.connect(Number(target.port || 5432), target.hostname), frozen: false };
    links.push(link);
    client.on('data', data => { if (!link.frozen) link.server.write(data); }).on('error', () => {})
      .on('close', () => { if (!link.cut && !link.frozen) link.server.destroy(); }); // 一般的斷線要讓資料庫知道，不然鎖不會放
    link.server.on('data', data => { if (!link.frozen && !client.destroyed) client.write(data); }).on('error', () => {}).on('close', () => { if (!link.frozen) client.destroy(); });
  });
  await new Promise(done => relay.listen(0, '127.0.0.1', done));
  const through = new URL(TEST_PG_URL);
  Object.assign(through, { hostname: '127.0.0.1', port: relay.address().port });
  /** 只切自己這一邊，資料庫還以為連著 */
  const cut = link => { link.cut = true; link.client.resetAndDestroy(); };
  const others = async name => Number((await pg.query("SELECT COUNT(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid::bigint = 764139 AND objid::bigint = hashtext($1)::bigint & 4294967295", [name])).rows[0].n);
  async function scenario(name, prepare = async () => {}) {
    let state = 'off', prepared = 0;
    const lock = await holdServerLock({ connect: () => connectPg(through.href), schema: name, exclusive: true, onLost: () => { state = 'lost'; }, onRefused: () => { state = 'refused'; } });
    await lock.whenHeld(async () => { const n = ++prepared; await prepare(n); return () => { state = 'active' + n; }; });
    assert.equal(state, 'active1');
    return { state: () => state, link: links.at(-1), lock };
  }

  // 只有自己這邊被切斷，資料庫還留著舊連線：不會被自己的舊鎖擋住
  const ghost = await scenario('ghost');
  cut(ghost.link);
  await until(() => ghost.state() === 'lost', 3000, '斷線就停用');
  await until(() => ghost.state() === 'active2', 8000, '關掉自己的舊連線後拿回鎖');
  assert.equal(await others('ghost'), 1);

  // 連線沒有斷，只是再也沒有回應：定期檢查會發現
  const silent = await scenario('silent');
  silent.link.frozen = true;
  await until(() => silent.state() === 'lost', 15000, '沒有回應也算斷線');
  await until(() => silent.state() === 'active2', 8000, '恢復');

  // 重新核對失敗會再試；核對途中鎖又斷了，那一次的結果不能生效
  const flaky = await scenario('flaky', async n => {
    if (n === 2) throw new Error('核對失敗');
    if (n === 3) { cut(links.at(-1)); await wait(300); }
  });
  cut(flaky.link);
  const seen = new Set();
  await until(() => { seen.add(flaky.state()); return flaky.state() === 'active4'; }, 15000, '最後恢復');
  assert.ok(!seen.has('active3') && !seen.has('refused'), [...seen].join());
  const before = [ghost, silent, flaky].map(one => one.state());
  await Promise.all([ghost, silent, flaky].map(({ lock }) => lock.close()));
  // 正在問的那一句做完，資料庫才會發現斷線
  await until(async () => !(await others('ghost')) && !(await others('flaky')), 8000, '關掉後要放鎖');
  await wait(1500);
  assert.deepEqual([ghost, silent, flaky].map(one => one.state()), before, '自己關掉的不算斷線');
  assert.deepEqual([await others('ghost'), await others('flaky')], [0, 0], '關掉後不會再拿鎖');

  // 正在重新拿鎖的時候關閉：之後才拿到的要放掉，不然會一直占著
  let letIn = null, opened = 0;
  const leaving = await holdServerLock({ schema: 'leaving', exclusive: true, connect: async () => {
    const client = await connectPg(through.href);
    if (opened++) await new Promise(done => { letIn = done; });
    return client;
  } });
  cut(links.at(-1));
  await until(() => letIn, 8000, '開始重新拿鎖');
  const closing = leaving.close();
  letIn();
  await closing;
  await until(async () => !(await others('leaving')), 5000, '關閉時還在拿的鎖也要放掉'); // 連線關掉之後，資料庫要一下子才放

  // 第一次核對途中鎖就沒了：不能生效。連線時請資料庫早點發現斷線
  const asked = [];
  const early = await holdServerLock({ schema: 'early', exclusive: true, connect: async () => {
    const client = await connectPg(through.href), query = client.query.bind(client);
    client.query = (...args) => { asked.push(args[0]); return query(...args); };
    return client;
  } });
  let applied = 0;
  await assert.rejects(early.whenHeld(async () => { if (!applied) { links.at(-1).client.resetAndDestroy(); await wait(200); } return () => { applied++; }; }), /鎖的連線中斷/);
  assert.equal(applied, 0);
  assert.ok(['idle = 10', 'interval = 5', 'count = 3'].every(text => asked.includes('SET tcp_keepalives_' + text)));
  await early.close();

  // 一般伺服器斷線後，發現別人已經獨占：說一次就停，不再重試
  let refusals = 0, tries = 0;
  const shared = await holdServerLock({ schema: 'taken', connect: () => { tries++; return connectPg(through.href); }, onRefused: () => { refusals++; } });
  const [{ pid }] = (await pg.query("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid::bigint = 764139 AND objid::bigint = hashtext('taken')::bigint & 4294967295")).rows;
  await pg.query('SELECT pg_terminate_backend($1, 3000)', [pid]);
  const taker = await holdServerLock({ schema: 'taken', exclusive: true, connect: () => connectPg(TEST_PG_URL) });
  await until(() => refusals, 5000, '發現別人獨占');
  const stoppedAt = tries;
  await wait(2500);
  assert.deepEqual([refusals, tries], [1, stoppedAt]);
  await shared.close(); await taker.close();
  relay.close();
  for (const link of links) link.server.destroy();
  console.log('server-lock-test：獨占、互斥、斷線擋下與恢復都正常');
} finally {
  await Promise.all(kids.map(stopChild));
  await pg.end();
  fs.rmSync(dir, { recursive: true, force: true });
}
