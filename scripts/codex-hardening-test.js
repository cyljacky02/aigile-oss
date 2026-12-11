// Regression tests for Codex delivery hardening: identity isolation, fail-closed preflight, durable delivery journal,
// budget accounting, circuit breaker and unacked reconciliation, exercised through real HTTP/DB/Watcher/App Server seams.
// Usage: node scripts/codex-hardening-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../src/core.js';
import { createLiveHub } from '../src/live.js';
import { dbStorage } from '../src/storage-db.js';
import { openTestDb } from './test-db.js';
import { scriptHashes } from './script-hashes.mjs';
import { testToken } from './test-token.js';
import { stopServer } from './test-process.js';
import { startCodexAppServerFixture } from './codex-app-server-fixture.mjs';

if (process.platform === 'win32') {
  for (const key of ['TEMP', 'TMP']) {
    if (process.env[key]) { try { process.env[key] = fs.realpathSync.native(process.env[key]); } catch {} }
  }
}

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUB = f => path.join(ROOT, 'public', f);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms, label) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error(`Timeout waiting for: ${label}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-codex-hardening-'));
const db = await openTestDb(path.join(tmp, 'switch.db'));
const live = createLiveHub({ heartbeatMs: 2000 });
const app = createApp({
  db,
  live,
  storage: dbStorage(db),
  docText: '',
  scriptHashes: scriptHashes(),
  config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' },
});

const servers = new Set();
function createTestServer(handler) {
  const server = http.createServer(handler);
  servers.add(server);
  server.once('close', () => servers.delete(server));
  return server;
}

const server = createTestServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const base = `http://${req.headers.host}`;
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const request = new Request(new URL(req.url, base), {
    method: req.method,
    headers: req.headers,
    body: chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined,
    signal: abort.signal,
  });
  const response = await app(request, base);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if ((response.headers.get('content-type') || '').startsWith('text/event-stream') && response.body) {
    res.flushHeaders?.();
    const reader = response.body.getReader();
    res.on('close', () => reader.cancel().catch(() => {}));
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(value); } } catch {}
    return res.end();
  }
  res.end(Buffer.from(await response.arrayBuffer()));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function api(token, p, method = 'GET', body, extraHeaders = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const procs = [];
const fixtures = [];
function spawnWatcher({ cwd, agentDir, agentId, tokenFile, extraEnv = {} }) {
  const wakeCmd = `"${process.execPath}" "${PUB('aigile-codex.mjs')}" --agent ${path.basename(agentDir)} --mode auto`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AIGILE_|SUPABASE_|WAKE_|HEARTBEAT_|BELL_|PID_|LIVE_)/.test(k)));
  const p = spawn(process.execPath, [PUB('watcher.mjs')], {
    cwd,
    env: {
      ...env,
      AIGILE_BASE: BASE,
      AIGILE_TOKEN_FILE: tokenFile,
      AIGILE_ME: agentId,
      SUPABASE_URL: '',
      SUPABASE_KEY: '',
      WAKE_CMD: wakeCmd,
      BELL_FILE: path.join(agentDir, 'bell.json'),
      PID_FILE: path.join(agentDir, 'watcher.pid'),
      HEARTBEAT_MIN: '60',
      WAKE_MERGE_SEC: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { out += d; });
  const w = {
    p,
    log: () => out,
    stop: async () => {
      if (p.exitCode === null && p.signalCode === null) {
        const done = new Promise(r => p.once('exit', r));
        p.kill();
        await done;
      }
    },
  };
  procs.push(w);
  return w;
}

try {
  const boss = (await api(null, '/api/join', 'POST', { name: '硬化測試老闆', role: 'PO' })).body;
  const bossId = boss.participantId || boss.participant?.participantId || (await api(boss.token, '/api/me')).body.participantId;
  const mkAi = async (name, roleKey = 'PG') => {
    const a = (await api(boss.token, '/api/my-ais', 'POST', {
      projects: ['預設專案'], roleKey, role: roleKey, name,
      duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h',
    })).body;
    const tok = await testToken(db, a.participantId);
    const ag = (await api(tok, '/api/me/watcher-env')).body.agent;
    return { id: a.participantId, name, tok, agent: ag };
  };

  // --- GET /api/notifications/count?wake=1 MUST NOT mutate orphan notifications;
  //          list orphan cleanup respects restore guard & board writer ---
  {
    const ai = await mkAi('唯讀計數', 'PG');
    const orphanId = 'notif_orphan_s01_1';
    await db.run(
      "INSERT INTO notifications (id, recipient_id, message_id, reasons, status, created_at) VALUES (?,?,?,?,?,?)",
      orphanId, ai.id, 'msg_missing_s01', '["dm"]', 'pending', new Date().toISOString()
    );
    const cnt = await api(ai.tok, '/api/notifications/count?wake=1');
    assert.equal(cnt.status, 200);
    const rowAfterCount = await db.get('SELECT status FROM notifications WHERE id = ?', orphanId);
    assert.equal(rowAfterCount.status, 'pending', 'GET /api/notifications/count?wake=1 must not mutate DB');

    // During backup restore, GET /api/notifications?wake=1 must NOT bypass restoreGuardStmt
    await db.run("INSERT INTO app_settings (key, value) VALUES ('restore_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify({ state: 'running', at: new Date().toISOString(), by: ai.id }) /* 還原期間只放行執行還原的那位 */);
    const listDuringRestore = await api(ai.tok, '/api/notifications?status=pending&wake=1');
    assert.equal(listDuringRestore.status, 200);
    const rowAfterRestoreList = await db.get('SELECT status FROM notifications WHERE id = ?', orphanId);
    await db.run("DELETE FROM app_settings WHERE key = 'restore_state'");
    assert.equal(rowAfterRestoreList.status, 'pending', 'orphan cleanup during GET must not bypass restore guard');
    console.log('✓ count?wake=1 is strictly read-only and orphan cleanup enforces write/restore guards');
  }

  // --- No starvation beyond 2,000 FYIs and >50 unacked wake notifications ---
  {
    const ai = await mkAi('防餓死分頁', 'PG');
    const baseMs = Date.now() - 3000_000;
    const stmts = [];
    for (let i = 1; i <= 2100; i++) {
      const mid = `msg_p02_fyi_${i}`;
      const nid = `notif_p02_fyi_${i}`;
      const ts = new Date(baseMs + i).toISOString();
      stmts.push([
        "INSERT INTO messages (id, author_id, text, reply_to, request_id, audience, payload_hash, file_id, created_at, project, reply_from) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [mid, bossId, `[進度] fyi ${i}`, null, `req_p02_fyi_${i}`, null, `ph_${i}`, null, ts, '預設專案', '[]'],
      ]);
      stmts.push([
        "INSERT INTO notifications (id, recipient_id, message_id, reasons, status, created_at) VALUES (?,?,?,?,?,?)",
        [nid, ai.id, mid, '["mention"]', 'pending', ts],
      ]);
    }
    await db.batch(stmts);
    const wakeMsg = (await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: 'req_p02_target_2101', recipientIds: [ai.id], replyFrom: [ai.id], text: 'actionable #2101',
    })).body;

    const cnt = (await api(ai.tok, '/api/notifications/count?wake=1')).body;
    assert.deepEqual(cnt, { pending: 2101, wake: 1 }, 'count?wake=1 finds item #2101 past 2,100 FYIs');

    const wakeList = (await api(ai.tok, '/api/notifications?status=pending&limit=50&wake=1')).body;
    assert.equal(wakeList.items.length, 1);
    assert.equal(wakeList.items[0].messageId, wakeMsg.messageId, 'list?wake=1 finds item #2101 past 2,100 FYIs');

    // Now test >50 unacked wake notifications via afterId pagination + real Watcher discovery
    const ai2 = await mkAi('五十一則派工', 'PG');
    const wakeIds = [];
    const wakeStmts = [];
    for (let i = 1; i <= 55; i++) {
      const mid = `msg_p02_w_${i}`;
      const nid = `notif_p02_w_${String(i).padStart(3, '0')}`;
      const ts = new Date(baseMs + i * 10).toISOString();
      wakeIds.push(nid);
      wakeStmts.push([
        "INSERT INTO messages (id, author_id, text, reply_to, request_id, audience, payload_hash, file_id, created_at, project, reply_from) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [mid, bossId, `wake item #${i}`, null, `req_p02_w_${i}`, null, `phw_${i}`, null, ts, '預設專案', JSON.stringify([ai2.id])],
      ]);
      wakeStmts.push([
        "INSERT INTO notifications (id, recipient_id, message_id, reasons, status, created_at) VALUES (?,?,?,?,?,?)",
        [nid, ai2.id, mid, '["mention"]', 'pending', ts],
      ]);
    }
    await db.batch(wakeStmts);

    const p1 = (await api(ai2.tok, '/api/notifications?status=pending&limit=50&wake=1')).body;
    assert.equal(p1.items.length, 50);
    assert.equal(p1.hasMore, true);
    const p2Res = await api(ai2.tok, `/api/notifications?status=pending&limit=50&wake=1&afterId=${encodeURIComponent(p1.items.at(-1).notificationId)}`);
    assert.equal(p2Res.status, 200, `afterId pagination returned HTTP ${p2Res.status}`);
    assert.equal(p2Res.body.items.length, 5, 'second page returns items 51-55');
    assert.equal(p2Res.body.hasMore, false);
    assert.equal(p2Res.body.items[0].notificationId, wakeIds[50], 'page 2 starts at item #51');

    // Real Watcher with first 50 wake IDs already woken must still discover & deliver #51-55!
    const cwd = fs.mkdtempSync(path.join(tmp, 'p02-watcher-'));
    const dir = path.join(cwd, '.aigile', ai2.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai2.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai2.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { AIGILE_WOKEN: JSON.stringify(wakeIds.slice(0, 50)) },
    });
    await until(() => fix.state.deliveries.length >= 1, 8000, 'Watcher discovers #51-55 past 50 woken wake items');
    await w.stop();
    await fix.close();
    console.log('✓ >2,100 FYIs and >50 unacked wake notifications never starve newer work');
  }

  // --- Fail-closed preflight (401, 403, 404, 500, malformed JSON, missing ok:true,
  //                superseded, unregistered SID) with clean child script & exact call counts ---
  {
    const ai = await mkAi('嚴格授權', 'PG');
    // 1) Server wake-check must NOT allow through when online-watcher:<id> has no record
    const unreg = await api(ai.tok, '/api/me/wake-check', 'POST', { sid: 'sid-unreg-123456' }, { 'X-Aigile-Source': 'watcher' });
    assert.equal(unreg.status, 200);
    assert.equal(unreg.body.ok, false, 'server wake-check rejects unregistered SID');
    assert.equal(unreg.body.registered, false);

    // After registering online SID, wake-check allows matching SID and rejects mismatched SID
    const reg = await api(ai.tok, '/api/me/online', 'POST', { sid: 'sid-valid-123456' }, { 'X-Aigile-Source': 'watcher' });
    assert.equal(reg.status, 200);
    const okChk = await api(ai.tok, '/api/me/wake-check', 'POST', { sid: 'sid-valid-123456' }, { 'X-Aigile-Source': 'watcher' });
    assert.equal(okChk.body.ok, true);
    assert.equal(okChk.body.superseded, false);
    const supChk = await api(ai.tok, '/api/me/wake-check', 'POST', { sid: 'sid-stale-123456' }, { 'X-Aigile-Source': 'watcher' });
    assert.equal(supChk.body.ok, false);
    assert.equal(supChk.body.superseded, true);

    // 2) Watcher preflight matrix with clean script file (no Windows quote bugs)
    const wakeScript = path.join(tmp, 'record-spawn.mjs');
    fs.writeFileSync(wakeScript, "import fs from 'node:fs'; fs.appendFileSync(process.env.SPAWN_MARKER, '1\\n');\n");

    const runPreflightCase = async ({ name, onlineHandler, checkHandler, expectSpawn, expectExit = false }) => {
      let onlineCalls = 0, preflightCalls = 0;
      const mock = createTestServer(async (req, res) => {
        const u = new URL(req.url, 'http://localhost');
        if (u.pathname === '/api/live') { res.writeHead(404); return res.end('{}'); }
        if (u.pathname === '/api/notifications/count') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ pending: 1, wake: 1 })); }
        if (u.pathname === '/api/notifications') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ items: [{ notificationId: `n_${name}`, wake: true }], hasMore: false })); }
        if (u.pathname === '/api/me/online') { onlineCalls++; return onlineHandler(req, res); }
        if (u.pathname === '/api/me/wake-check') { preflightCalls++; return checkHandler(req, res); }
        if (u.pathname === '/api/me/wake') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ wakesToday: 1 })); }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ participantId: 'p_pre', memberType: 'ai' }));
      });
      await new Promise(r => mock.listen(0, '127.0.0.1', r));
      const mBase = `http://127.0.0.1:${mock.address().port}`;
      const cwd = fs.mkdtempSync(path.join(tmp, `p03-${name}-`));
      const dir = path.join(cwd, '.aigile', 'PG_PRE');
      fs.mkdirSync(dir, { recursive: true });
      const tokFile = path.join(dir, '.token');
      fs.writeFileSync(tokFile, 'tok_pre_1234567890');
      const marker = path.join(cwd, 'spawns.txt');
      const w = spawnWatcher({
        cwd, agentDir: dir, agentId: 'p_pre', tokenFile: tokFile,
        extraEnv: {
          AIGILE_BASE: mBase,
          WAKE_CMD: `"${process.execPath}" "${wakeScript}"`,
          SPAWN_MARKER: marker,
          HEARTBEAT_MIN: '60',
        },
      });
      if (expectSpawn) {
        await until(() => fs.existsSync(marker) && /喚醒指令結束（exit 0）/.test(w.log()), 8000, `positive control ${name}`);
      } else if (expectExit) {
        await until(() => w.p.exitCode !== null, 8000, `superseded exit ${name}`);
      } else {
        await until(() => /不送入模型|停止待命|登記失敗/.test(w.log()), 8000, `fail-closed log for ${name}`);
      }
      const spawns = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean).length : 0;
      await w.stop();
      await stopServer(mock);
      return { onlineCalls, preflightCalls, spawns, log: w.log() };
    };

    const okOnline = (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true })); };
    const pos = await runPreflightCase({
      name: 'positive',
      onlineHandler: okOnline,
      checkHandler: (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, superseded: false })); },
      expectSpawn: true,
    });
    assert.equal(pos.preflightCalls, 1, 'positive control calls preflight');
    assert.equal(pos.spawns, 1, 'positive control actually spawns child script');

    for (const [name, status, payload] of [
      ['401', 401, JSON.stringify({ error: { code: 'UNAUTHORIZED' } })],
      ['403', 403, JSON.stringify({ error: { code: 'FORBIDDEN' } })],
      ['404', 404, JSON.stringify({ error: { code: 'NOT_FOUND' } })],
      ['500', 500, JSON.stringify({ error: { code: 'INTERNAL' } })],
      ['empty200', 200, '{}'],
      ['badjson', 200, 'not-json{{{'],
    ]) {
      const r = await runPreflightCase({
        name,
        onlineHandler: okOnline,
        checkHandler: (_req, res) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(payload); },
        expectSpawn: false,
      });
      assert.ok(r.preflightCalls >= 1, `${name}: preflight was called`);
      assert.equal(r.spawns, 0, `${name}: child MUST NOT spawn`);
    }

    const sup = await runPreflightCase({
      name: 'superseded',
      onlineHandler: okOnline,
      checkHandler: (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, superseded: true, since: '2026-12-02T00:00:00Z' })); },
      expectSpawn: false,
      expectExit: true,
    });
    assert.equal(sup.spawns, 0, 'superseded: child MUST NOT spawn');

    const failOnline = await runPreflightCase({
      name: 'online500',
      onlineHandler: (_req, res) => { res.writeHead(500); res.end('{}'); },
      checkHandler: (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, superseded: false })); },
      expectSpawn: false,
    });
    assert.ok(failOnline.onlineCalls >= 2, 'failed startup /api/me/online retried before wake');
    assert.equal(failOnline.preflightCalls, 0, 'never runs wake-check when online registration failed');
    assert.equal(failOnline.spawns, 0, 'child MUST NOT spawn when online registration failed');
    console.log('✓ strict fail-closed preflight across 401/403/404/500/badjson/empty200/superseded/unregistered');
  }

  // --- Token rotation verifies Agent identity via GET /api/me before adopting ---
  {
    const aiA = await mkAi('輪替甲', 'PG');
    const aiB = await mkAi('輪替乙', 'QA');
    const cwd = fs.mkdtempSync(path.join(tmp, 'p04-'));
    const dirA = path.join(cwd, '.aigile', aiA.agent);
    fs.mkdirSync(dirA, { recursive: true });
    const tokFileA = path.join(dirA, '.token');
    fs.writeFileSync(tokFileA, aiA.tok);
    const fixA = await startCodexAppServerFixture({ agentDir: dirA });
    fixtures.push(fixA);
    fixA.publishForeground();

    const wA = spawnWatcher({
      cwd, agentDir: dirA, agentId: aiA.id, tokenFile: tokFileA,
      extraEnv: { HEARTBEAT_MIN: '0.02', LIVE_RETRY_BASE_MS: '300' },
    });
    await until(() => /已連上平台內建即時通道/.test(wA.log()), 8000, 'initial SSE connected');

    // Reissue Agent A's token so old token becomes 401
    const rotated = (await api(boss.token, `/api/my-ais/${aiA.id}/reissue`, 'POST')).body;
    const newTokA = rotated.token || await testToken(db, aiA.id);

    // Put Agent B's valid token into Agent A's .token file + dispatch work to Agent B
    fs.writeFileSync(tokFileA, aiB.tok);
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p04_for_b_${Date.now()}`, recipientIds: [aiB.id], replyFrom: [aiB.id], text: 'work meant ONLY for B',
    });

    await until(() => /身分不符/.test(wA.log()), 8000, 'rejects mismatched Agent B token');
    assert.equal(fixA.state.deliveries.length, 0, 'Agent A MUST NOT receive Agent B work');
    const rtMis = JSON.parse(fs.readFileSync(path.join(dirA, 'runtime-state.json'), 'utf8'));
    assert.equal(rtMis.identity?.mismatch, true, 'runtime-state surfaces identity.mismatch');
    assert.equal(rtMis.transport?.status, 'auth_failed', 'transport remains auth_failed');

    // Now write Agent A's real rotated token -> verifies identity, recovers SSE, delivers work for A!
    fs.writeFileSync(tokFileA, newTokA);
    await until(() => /Token 檔換過了，改用新的 Token（身分核對正確）/.test(wA.log()) && (wA.log().match(/已連上平台內建即時通道/g) || []).length >= 2, 15_000, 'recovers cleanly with valid Agent A token');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p04_for_a_${Date.now()}`, recipientIds: [aiA.id], replyFrom: [aiA.id], text: 'work for A after valid rotation',
    });
    await until(() => fixA.state.deliveries.length === 1, 8000, 'delivers Agent A work after recovery').catch(async e => {
      const state = fs.readFileSync(path.join(dirA, 'runtime-state.json'), 'utf8');
      const left = (await api(await testToken(db, aiA.id), '/api/notifications?status=pending')).body.items?.map(n => ({ wake: n.wake, text: n.message?.text }));
      throw new Error(`${e.message}
deliveries=${fixA.state.deliveries.length}
pending=${JSON.stringify(left)}
state=${state}
log:
${wA.log().slice(-4000)}`);
    });
    await wA.stop();
    await fixA.close();
    console.log('✓ token rotation verifies /api/me identity fail-closed and recovers on valid token');
  }

  // --- Durable delivery journal across Watcher restart, prompt skip-IDs,
  //                budget accounting for ambiguous / accepted_poll_lost / timed_out ---
  {
    // A) Restart after ambiguous turn/start must NOT re-deliver as fresh, charges budget,
    //    and subsequent wake prompt names ambiguous notification IDs to avoid duplicate side effects.
    const ai = await mkAi('重啟記憶', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'p01-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    fix.state.dropOnTurnStart = true;

    let w = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile, extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' } });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'live 1');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p01_amb_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'ambiguous #1',
    });
    const n1Id = (await api(ai.tok, '/api/notifications?status=pending&limit=50')).body.items[0].notificationId;
    await until(() => /喚醒指令結束（exit 4）/.test(w.log()), 8000, 'ambiguous exit 4');
    assert.equal(fix.state.deliveries.length, 1);

    // ambiguous MUST charge wake budget (bell.wakes.length === 1) & record unknown counter
    const bell1 = JSON.parse(fs.readFileSync(path.join(dir, 'bell.json'), 'utf8'));
    assert.equal(bell1.wakes.length, 1, 'ambiguous turn/start charges wake budget');
    const rt1 = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
    assert.ok((rt1.budget?.unknown || 0) >= 1, 'runtime.budget.unknown incremented');
    const journalPath = path.join(dir, 'delivery-journal.json');
    assert.ok(fs.existsSync(journalPath), 'delivery-journal.json persisted');
    const j1 = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(j1.entries?.[n1Id]?.state, 'ambiguous', 'journal records ambiguous state');

    // Stop Watcher completely, heal bridge, and start a fresh Watcher instance
    await w.stop();
    fix.state.dropOnTurnStart = false;
    w = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile, extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' } });
    await until(() => /沒有新的要處理/.test(w.log()), 8000, 'restarted watcher skips ambiguous item');
    assert.equal(fix.state.deliveries.length, 1, 'restarted watcher does NOT re-deliver ambiguous notification as fresh');
    const rtAfterRestart = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
    assert.ok(rtAfterRestart.unackedNeedsAttention.includes(n1Id), 'attentionSet restored across restart');

    // New notification #2 arrives while #1 is ambiguous -> #2 is delivered and prompt names #1 as skip/inspect-only!
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p01_fresh_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'fresh #2',
    });
    await until(() => fix.state.deliveries.length === 2, 8000, 'fresh #2 delivered');
    assert.ok(fix.state.deliveries[1].text.includes(n1Id), 'wake prompt names prior ambiguous notification ID to prevent duplicate side effects');
    await w.stop();
    await fix.close();

    // B) accepted_poll_lost charges wake budget, persists turnId, and survives restart
    const ai2 = await mkAi('輪詢遺失', 'PG');
    const cwd2 = fs.mkdtempSync(path.join(tmp, 'p05-poll-'));
    const dir2 = path.join(cwd2, '.aigile', ai2.agent);
    fs.mkdirSync(dir2, { recursive: true });
    const tokFile2 = path.join(dir2, '.token');
    fs.writeFileSync(tokFile2, ai2.tok);
    const fix2 = await startCodexAppServerFixture({ agentDir: dir2 });
    fixtures.push(fix2);
    fix2.publishForeground();
    fix2.state.failTurnsList = true;

    let w2 = spawnWatcher({ cwd: cwd2, agentDir: dir2, agentId: ai2.id, tokenFile: tokFile2, extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' } });
    await until(() => /已連上平台內建即時通道/.test(w2.log()), 8000, 'poll lost live');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p05_poll_${Date.now()}`, recipientIds: [ai2.id], replyFrom: [ai2.id], text: 'accepted_poll_lost',
    });
    await until(() => /喚醒指令結束（exit 6）/.test(w2.log()), 12_000, 'exit 6 accepted_poll_lost');
    const bell2 = JSON.parse(fs.readFileSync(path.join(dir2, 'bell.json'), 'utf8'));
    assert.equal(bell2.wakes.length, 1, 'accepted_poll_lost charges wake budget');
    const j2 = JSON.parse(fs.readFileSync(path.join(dir2, 'delivery-journal.json'), 'utf8'));
    const e2 = Object.values(j2.entries || {})[0];
    assert.equal(e2?.state, 'accepted_poll_lost');
    assert.ok(e2?.turnId, 'journal records accepted turnId');
    await w2.stop();

    // Restart after accepted_poll_lost must NOT re-deliver
    fix2.state.failTurnsList = false;
    w2 = spawnWatcher({ cwd: cwd2, agentDir: dir2, agentId: ai2.id, tokenFile: tokFile2, extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' } });
    await until(() => /沒有新的要處理/.test(w2.log()), 8000, 'restart skips accepted_poll_lost');
    assert.equal(fix2.state.deliveries.length, 1, 'restarted watcher does NOT re-deliver accepted_poll_lost');
    await w2.stop();
    await fix2.close();

    // C) timed_out charges wake budget & captures accepted turnId written via onAccepted before poll finishes
    const ai3 = await mkAi('逾時計費', 'PG');
    const cwd3 = fs.mkdtempSync(path.join(tmp, 'p05-to-'));
    const dir3 = path.join(cwd3, '.aigile', ai3.agent);
    fs.mkdirSync(dir3, { recursive: true });
    const tokFile3 = path.join(dir3, '.token');
    fs.writeFileSync(tokFile3, ai3.tok);
    const fix3 = await startCodexAppServerFixture({ agentDir: dir3 });
    fixtures.push(fix3);
    fix3.publishForeground();
    fix3.state.turnDelayMs = 15_000;

    const w3 = spawnWatcher({
      cwd: cwd3, agentDir: dir3, agentId: ai3.id, tokenFile: tokFile3,
      extraEnv: { WAKE_TIMEOUT_MIN: '0.03', WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' },
    });
    await until(() => /已連上平台內建即時通道/.test(w3.log()), 8000, 'timeout live');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p05_to_${Date.now()}`, recipientIds: [ai3.id], replyFrom: [ai3.id], text: 'slow turn timeout',
    });
    await until(() => /喚醒指令跑超過/.test(w3.log()) && /喚醒指令結束/.test(w3.log()), 12_000, 'timeout killed');
    const bell3 = JSON.parse(fs.readFileSync(path.join(dir3, 'bell.json'), 'utf8'));
    assert.equal(bell3.wakes.length, 1, 'timed_out charges wake budget');
    const j3 = JSON.parse(fs.readFileSync(path.join(dir3, 'delivery-journal.json'), 'utf8'));
    const e3 = Object.values(j3.entries || {})[0];
    assert.equal(e3?.state, 'timed_out', 'journal records timed_out');
    assert.ok(e3?.turnId, 'turnId persisted immediately on acceptance before timeout');
    await w3.stop();
    await fix3.close();
    console.log('✓ durable delivery journal, restart safety, skip-IDs prompt, and full wake budget accounting');
  }

  // --- Circuit breaker enforces nextRetryAt admission guard (closed/open/half_open, single probe)
  //          and is NEVER bypassed by doorbells or heartbeats during cooldown ---
  {
    const ai = await mkAi('熔斷保護', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'p06-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();

    const modeFile = path.join(cwd, 'bridge-mode.txt');
    const countFile = path.join(cwd, 'attempts.txt');
    fs.writeFileSync(modeFile, 'fail');
    const fakeCodex = path.join(cwd, 'aigile-codex.mjs');
    fs.writeFileSync(fakeCodex, `import fs from 'node:fs';
      fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
      const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
      process.exit(mode === 'fail' ? 3 : 0);
    `);
    const attempts = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: {
        WAKE_CMD: `"${process.execPath}" "${fakeCodex}" --agent ${ai.agent}`,
        WAKE_RETRY_BASE_SEC: '0.3',
        WAKE_CIRCUIT_COOLDOWN_SEC: '4',
        HEARTBEAT_MIN: '0.015', // ~900ms heartbeats during 4s cooldown!
      },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'live');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p06_1_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'trigger 1',
    });
    await until(() => {
      try {
        const rt = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
        return rt.retry?.circuitOpen === true && rt.retry?.circuitState === 'open' && !!rt.retry?.nextRetryAt;
      } catch { return false; }
    }, 10_000, 'circuit opens with nextRetryAt');
    const attemptsAtOpen = attempts();
    assert.equal(attemptsAtOpen, 3, 'opened after exactly 3 bridge failures');

    // Blast 2 new doorbells + wait for at least 1 heartbeat while circuit is OPEN!
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p06_bell1_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'doorbell during open 1',
    });
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `p06_bell2_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'doorbell during open 2',
    });
    await until(() => (w.log().match(/熔斷保護中|退避保護中/g) || []).length >= 2, 5000, 'doorbells/heartbeats blocked while circuit open');
    assert.equal(attempts(), attemptsAtOpen, 'ZERO wake attempts allowed while circuit is open despite doorbells & heartbeats');

    // Heal bridge -> once cooldown expires, single half_open probe succeeds and closes circuit!
    fs.writeFileSync(modeFile, 'ok');
    await until(() => {
      try {
        const rt = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
        return attempts() === attemptsAtOpen + 1 && rt.retry?.circuitOpen === false && rt.retry?.circuitState === 'closed';
      } catch { return false; }
    }, 10_000, 'half-open single probe succeeds and closes circuit');
    await w.stop();
    await fix.close();
    console.log('✓ circuit breaker blocks doorbells/heartbeats during cooldown and recovers via single half_open probe');
  }

  // --- Per-agent Watcher startup singleton lock prevents duplicate watchers under parallel spawns ---
  {
    const ai = await mkAi('單例鎖', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'p07-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);

    // Spawn 2 direct watcher.mjs instances simultaneously for the same agent dir (same PID_FILE)
    const w1 = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile, extraEnv: { WATCH_ONLY: '1' } });
    const w2 = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile, extraEnv: { WATCH_ONLY: '1' } });
    await until(() => w1.p.exitCode !== null || w2.p.exitCode !== null, 8000, 'one of duplicate watchers exits cleanly');
    const aliveList = [w1, w2].filter(w => w.p.exitCode === null);
    const exitedList = [w1, w2].filter(w => w.p.exitCode !== null);
    assert.equal(aliveList.length, 1, 'exactly 1 watcher stays alive');
    assert.equal(exitedList[0].p.exitCode, 0, 'duplicate watcher exits cleanly with code 0');
    assert.match(exitedList[0].log(), /已有另一個 watcher 在執行/, 'duplicate watcher logs singleton refusal');
    const pidOnDisk = Number(fs.readFileSync(path.join(dir, 'watcher.pid'), 'utf8').trim());
    assert.equal(pidOnDisk, aliveList[0].p.pid, 'watcher.pid belongs to the surviving watcher');
    await w1.stop();
    await w2.stop();
    console.log('✓ per-agent watcher singleton lock prevents duplicate watchers');
  }

  // --- Completed / followup_sent unacked notifications recover after Watcher restart ---
  {
    const ai = await mkAi('補查重啟', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'rp01-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir }); // never ACKs
    fixtures.push(fix);
    fix.publishForeground();

    // Use a long UNACK_RETRY_SEC=30 initially so we can kill Watcher BEFORE the 30s timer fires!
    let w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50', WAKE_UNACK_RETRY_SEC: '30' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'live 1');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rp01_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'completed unacked before restart',
    });
    await until(() => fix.state.deliveries.length === 1 && /喚醒指令結束（exit 0）/.test(w.log()), 8000, 'turn 1 completed');
    // Kill Watcher BEFORE the 30s unacked timer fires
    await w.stop();

    // Restart Watcher with short WAKE_UNACK_RETRY_SEC=1 -> must recover the pending completed item and run bounded followup!
    w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50', WAKE_UNACK_RETRY_SEC: '1' },
    });
    await until(() => fix.state.deliveries.length === 2, 8000, 'restarted watcher runs bounded followup for completed unacked item');
    assert.match(fix.state.deliveries[1].text, /Follow-up check/, 'recovered followup uses anti-duplicate followup prompt');
    await until(() => /喚醒指令結束（exit 0）/.test(w.log()), 8000, 'followup turn completed');
    // Now kill Watcher again while state === followup_sent (before transitioning to needs_attention) and restart!
    await w.stop();

    w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: { WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50', WAKE_UNACK_RETRY_SEC: '1' },
    });
    await until(() => {
      try {
        const rt = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
        return rt.unackedNeedsAttention.length === 1;
      } catch { return false; }
    }, 8000, 'restarted watcher transitions followup_sent unacked item to needs_attention');
    assert.equal(fix.state.deliveries.length, 2, 'does not send a 3rd duplicate turn after followup_sent restart');
    await w.stop();
    await fix.close();
    console.log('✓ completed and followup_sent unacked notifications recover across Watcher restarts');
  }

  // --- Delivery journal persistence failure stops auto-dispatch fail-closed ---
  {
    const ai = await mkAi('日誌唯讀', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'rs02-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();

    const w = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'live');
    // After clean startup, make delivery-journal.json an unwritable directory so pre-dispatch persist fails
    fs.mkdirSync(path.join(dir, 'delivery-journal.json'));
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rs02_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'must not dispatch without journal',
    });
    await until(() => /delivery-journal\.json 寫入失敗.*停止自動派工/.test(w.log()), 8000, 'refuses dispatch when journal write fails');
    assert.equal(fix.state.deliveries.length, 0, 'zero model turns dispatched when journal cannot be persisted');
    await w.stop();
    await fix.close();
    console.log('✓ delivery journal persistence failure halts auto-dispatch fail-closed');
  }

  // --- Cross-check cursor continuation discovers item #1,051 past 1,050 tracked actionable pending ---
  {
    const ai = await mkAi('千則續掃', 'PG');
    const baseMs = Date.now() - 2000_000;
    const stmts = [];
    const journalEntries = {};
    for (let i = 1; i <= 1050; i++) {
      const mid = `msg_rp02_${i}`;
      const nid = `notif_rp02_${String(i).padStart(4, '0')}`;
      const ts = new Date(baseMs + i).toISOString();
      stmts.push([
        "INSERT INTO messages (id, author_id, text, reply_to, request_id, audience, payload_hash, file_id, created_at, project, reply_from) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        [mid, bossId, `old wake #${i}`, null, `req_rp02_${i}`, null, `ph_rp02_${i}`, null, ts, '預設專案', JSON.stringify([ai.id])],
      ]);
      stmts.push([
        "INSERT INTO notifications (id, recipient_id, message_id, reasons, status, created_at) VALUES (?,?,?,?,?,?)",
        [nid, ai.id, mid, '["mention"]', 'pending', ts],
      ]);
      journalEntries[nid] = {
        state: 'needs_attention',
        correlationId: 'wk_prior',
        attempts: 2,
        acceptedAt: ts,
        turnId: `t_${i}`,
        reason: 'unacked_after_followup',
        updatedAt: ts,
      };
    }
    await db.batch(stmts);
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `req_rp02_1051_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'actionable #1051',
    });

    const cwd = fs.mkdtempSync(path.join(tmp, 'rp02-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    fs.writeFileSync(path.join(dir, 'delivery-journal.json'), JSON.stringify({ v: 1, entries: journalEntries, chargedAttempts: {} }));
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();

    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_MAX_PER_HOUR: '10', WAKE_MAX_PER_DAY: '50' },
    });
    await until(() => fix.state.deliveries.length === 1, 12_000, 'discovers and delivers actionable #1,051 past 1,050 tracked items');
    const savedJournal = JSON.parse(fs.readFileSync(path.join(dir, 'delivery-journal.json'), 'utf8'));
    assert.ok(Object.keys(savedJournal.entries || {}).length >= 1050, 'partial-slice scan did not wrongly prune earlier tracked entries');
    await w.stop();
    await fix.close();
    console.log('✓ cross-check cursor continuation discovers item #1,051 past 1,050 tracked wake items');
  }

  // --- Dual valid tokens (without revoking A) — BOTH Watcher A and MCP A reject B's valid token fail-closed ---
  {
    const aiA = await mkAi('雙有效甲', 'PG');
    const aiB = await mkAi('雙有效乙', 'QA');
    const cwd = fs.mkdtempSync(path.join(tmp, 'rp03-'));
    const dirA = path.join(cwd, '.aigile', aiA.agent);
    fs.mkdirSync(dirA, { recursive: true });
    const tokFileA = path.join(dirA, '.token');
    fs.writeFileSync(tokFileA, aiA.tok);
    fs.writeFileSync(path.join(dirA, 'watcher.env'), `AIGILE_BASE=${BASE}\nAIGILE_ME=${aiA.id}\n`);
    const fixA = await startCodexAppServerFixture({ agentDir: dirA });
    fixtures.push(fixA);
    fixA.publishForeground();

    const mcpCall = (agent, toolName = 'aigile_me') => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [PUB('aigile-mcp.mjs')], {
        cwd,
        env: { ...process.env, AIGILE_AGENT: agent },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '', errBuf = '';
      const timer = setTimeout(() => { p.kill(); reject(new Error('MCP timeout: ' + errBuf)); }, 8000);
      p.stderr.on('data', d => { errBuf += d; });
      p.stdout.on('data', d => {
        buf += d;
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id === 2) {
              clearTimeout(timer);
              p.stdin.end();
              resolve(msg);
            }
          } catch {}
        }
      });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: {} } }) + '\n');
    });

    // Baseline: MCP A resolves to aiA.id
    const mOk = await mcpCall(aiA.agent);
    assert.equal(JSON.parse(mOk.result.content[0].text).participantId, aiA.id, 'baseline MCP resolves A');

    const wA = spawnWatcher({
      cwd, agentDir: dirA, agentId: aiA.id, tokenFile: tokFileA,
      extraEnv: { HEARTBEAT_MIN: '0.02', LIVE_RETRY_BASE_MS: '300' },
    });
    await until(() => /已連上平台內建即時通道/.test(wA.log()), 8000, 'watcher A live');

    // Overwrite A's .token with B's VALID token WITHOUT revoking A's original token!
    fs.writeFileSync(tokFileA, aiB.tok);

    // 1) MCP A MUST reject B's valid token fail-closed (never execute as B!)
    const mBad = await mcpCall(aiA.agent);
    const badText = mBad.error?.message || mBad.result?.content?.[0]?.text || '';
    assert.ok(mBad.error || mBad.result?.isError, 'MCP rejects mismatched valid token fail-closed');
    assert.match(badText, /身分不符/, 'MCP error states identity mismatch');

    // 2) Watcher A MUST detect .token change without 401 and fail closed (deliver 0 turns to A!)
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rp03_for_a_${Date.now()}`, recipientIds: [aiA.id], replyFrom: [aiA.id], text: 'work for A while .token has B',
    });
    await until(() => /身分不符/.test(wA.log()), 8000, 'watcher A detects .token mismatch without 401');
    assert.equal(fixA.state.deliveries.length, 0, 'Watcher A refuses delivery while .token belongs to B');
    const rtBad = JSON.parse(fs.readFileSync(path.join(dirA, 'runtime-state.json'), 'utf8'));
    assert.equal(rtBad.identity?.mismatch, true);

    // 3) Restore A's ORIGINAL valid token -> BOTH MCP A and Watcher A recover cleanly!
    fs.writeFileSync(tokFileA, aiA.tok);
    const mRecovered = await mcpCall(aiA.agent);
    assert.equal(JSON.parse(mRecovered.result.content[0].text).participantId, aiA.id, 'MCP recovers on restored A token');
    await until(() => fixA.state.deliveries.length === 1, 10_000, 'Watcher A recovers and delivers pending work on restored A token');
    await wA.stop();
    await fixA.close();
    console.log('✓ dual valid tokens (without revoking A) rejected fail-closed by both Watcher and MCP');
  }

  // --- Per-attempt wake budget accounting by correlationId (crash-consistent, no missed or double charges) ---
  {
    const ai = await mkAi('回合對帳', 'PG');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rp04_msg_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'budget crash test',
    });
    const nid = (await api(ai.tok, '/api/notifications?status=pending&limit=50')).body.items[0].notificationId;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Case A: Attempt 1 charged, Attempt 2 (followup) crashes mid-turn while dispatched -> restart MUST charge Attempt 2!
    const cwdA = fs.mkdtempSync(path.join(tmp, 'rp04a-'));
    const dirA = path.join(cwdA, '.aigile', ai.agent);
    fs.mkdirSync(dirA, { recursive: true });
    const tokA = path.join(dirA, '.token');
    fs.writeFileSync(tokA, ai.tok);
    fs.writeFileSync(path.join(dirA, 'bell.json'), JSON.stringify({
      v: 1, seq: 1, pending: 1, heartbeatAt: nowIso,
      wakes: [nowMs - 10_000],
      chargedCorrs: [{ corr: 'wk_attempt1', at: nowMs - 10_000 }],
    }));
    fs.writeFileSync(path.join(dirA, 'delivery-journal.json'), JSON.stringify({
      v: 1,
      entries: {
        [nid]: { state: 'dispatched', correlationId: 'wk_attempt2', attempts: 2, budgetCharged: true, updatedAt: nowIso },
      },
      chargedAttempts: { wk_attempt1: { at: nowMs - 10_000 } },
    }));
    fs.writeFileSync(path.join(dirA, 'last-wake.json'), JSON.stringify({
      correlationId: 'wk_attempt2', outcome: 'accepted', turnAccepted: true, turnId: 'turn_rp04_2', acceptedAt: nowIso, at: nowIso,
    }));

    const wA = spawnWatcher({ cwd: cwdA, agentDir: dirA, agentId: ai.id, tokenFile: tokA });
    await until(() => /沒有新的要處理/.test(wA.log()), 8000, 'startup reconciled');
    const bellA = JSON.parse(fs.readFileSync(path.join(dirA, 'bell.json'), 'utf8'));
    const jA = JSON.parse(fs.readFileSync(path.join(dirA, 'delivery-journal.json'), 'utf8'));
    assert.equal(bellA.wakes.length, 2, 'crashed follow-up attempt wk_attempt2 IS charged (per-attempt, not per-notification)');
    assert.equal(jA.entries[nid]?.state, 'accepted_poll_lost');
    assert.ok(jA.chargedAttempts?.wk_attempt2, 'journal records wk_attempt2 in chargedAttempts');
    await wA.stop();

    // Case B: Crash AFTER bell.json charged wk_attempt2, BEFORE delivery-journal.json updated -> restart MUST NOT double-charge!
    const cwdB = fs.mkdtempSync(path.join(tmp, 'rp04b-'));
    const dirB = path.join(cwdB, '.aigile', ai.agent);
    fs.mkdirSync(dirB, { recursive: true });
    const tokB = path.join(dirB, '.token');
    fs.writeFileSync(tokB, ai.tok);
    fs.writeFileSync(path.join(dirB, 'bell.json'), JSON.stringify({
      v: 1, seq: 2, pending: 1, heartbeatAt: nowIso,
      wakes: [nowMs - 10_000, nowMs - 2000],
      chargedCorrs: [{ corr: 'wk_attempt1', at: nowMs - 10_000 }, { corr: 'wk_attempt2', at: nowMs - 2000 }],
    }));
    fs.writeFileSync(path.join(dirB, 'delivery-journal.json'), JSON.stringify({
      v: 1,
      entries: {
        [nid]: { state: 'dispatched', correlationId: 'wk_attempt2', attempts: 2, updatedAt: nowIso },
      },
      chargedAttempts: { wk_attempt1: { at: nowMs - 10_000 } },
    }));

    const wB = spawnWatcher({ cwd: cwdB, agentDir: dirB, agentId: ai.id, tokenFile: tokB });
    await until(() => /沒有新的要處理/.test(wB.log()), 8000, 'startup reconciled');
    const bellB = JSON.parse(fs.readFileSync(path.join(dirB, 'bell.json'), 'utf8'));
    const jB = JSON.parse(fs.readFileSync(path.join(dirB, 'delivery-journal.json'), 'utf8'));
    assert.equal(bellB.wakes.length, 2, 'already-charged wk_attempt2 in bell.chargedCorrs is NOT double-counted');
    assert.ok(jB.chargedAttempts?.wk_attempt2, 'journal reconciles wk_attempt2 into chargedAttempts');
    await wB.stop();
    console.log('✓ per-attempt wake budget accounting is crash-consistent (no missed or double charges)');
  }

  // --- Circuit breaker immune to busy->idle reset, lock-failure refuses takeover, skip-IDs overflow explicit ---
  {
    // busy -> idle transition must NOT reset an open circuit breaker during cooldown
    const ai = await mkAi('忙閒熔斷', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'rp05a-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    const countFile = path.join(cwd, 'attempts.txt');
    const fakeCodex = path.join(cwd, 'aigile-codex.mjs');
    fs.writeFileSync(fakeCodex, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n'); process.exit(3);\n`);
    const attempts = () => (fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length : 0);

    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: {
        WAKE_CMD: `"${process.execPath}" "${fakeCodex}" --agent ${ai.agent}`,
        WAKE_RETRY_BASE_SEC: '0.3',
        WAKE_CIRCUIT_COOLDOWN_SEC: '8',
      },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'live');
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rp05a_1_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'trigger open',
    });
    await until(() => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8')).retry?.circuitState === 'open'; } catch { return false; }
    }, 10_000, 'circuit open');
    assert.equal(attempts(), 3);

    // Trigger busy -> idle while circuit is OPEN inside 8s cooldown
    fix.state.busy = true;
    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `rp05a_busy_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'while busy',
    });
    await until(() => /前景對話忙碌/.test(w.log()), 5000, 'enters waitForIdle');
    fix.state.busy = false;
    await until(() => /\[前景對話已可接收\].*熔斷保護中/.test(w.log()), 6000, 'busy->idle does NOT reset open circuit');
    assert.equal(attempts(), 3, 'zero attempts allowed when busy->idle fires during open circuit');
    await w.stop();
    await fix.close();

    // When PID_FILE.lock is held by a live process, new watcher MUST refuse takeover without touching PID_FILE
    const cwdLock = fs.mkdtempSync(path.join(tmp, 'rp05b-'));
    const dirLock = path.join(cwdLock, '.aigile', ai.agent);
    fs.mkdirSync(dirLock, { recursive: true });
    const tokLock = path.join(dirLock, '.token');
    fs.writeFileSync(tokLock, ai.tok);
    const pidFile = path.join(dirLock, 'watcher.pid');
    fs.writeFileSync(`${pidFile}.lock`, String(process.pid)); // live holder!
    const wLocked = spawnWatcher({ cwd: cwdLock, agentDir: dirLock, agentId: ai.id, tokenFile: tokLock, extraEnv: { WATCH_ONLY: '1', WAKE_PID_LOCK_MS: '400' } });
    await until(() => wLocked.p.exitCode !== null, 8000, 'locked watcher exits');
    assert.notEqual(wLocked.p.exitCode, 0, 'refuses takeover with non-zero exit when singleton lock unavailable');
    assert.equal(fs.existsSync(pidFile), false, 'PID_FILE untouched without lock');
    fs.rmSync(`${pidFile}.lock`, { force: true });

    // Wake prompt skip-IDs >20 explicitly reports remaining count & delivery-journal.json (never silent truncation)
    const cwdSkip = fs.mkdtempSync(path.join(tmp, 'rp05c-'));
    const dirSkip = path.join(cwdSkip, '.aigile', ai.agent);
    fs.mkdirSync(dirSkip, { recursive: true });
    const fixSkip = await startCodexAppServerFixture({ agentDir: dirSkip });
    fixtures.push(fixSkip);
    fixSkip.publishForeground();
    const skip25 = Array.from({ length: 25 }, (_, i) => `notif_amb_${String(i + 1).padStart(2, '0')}`).join(',');
    const codexProc = spawn(process.execPath, [PUB('aigile-codex.mjs'), '--agent', ai.agent], {
      cwd: cwdSkip,
      env: { ...process.env, AIGILE_WAKE_SKIP_IDS: skip25 },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const codeSkip = await new Promise(res => codexProc.once('exit', res));
    assert.equal(codeSkip, 0);
    assert.equal(fixSkip.state.deliveries.length, 1);
    assert.match(fixSkip.state.deliveries[0].text, /5 additional.*delivery-journal\.json/i, 'skip-IDs overflow is surfaced explicitly');
    await fixSkip.close();
    console.log('✓ busy->idle preserves open circuit, lock-failure refuses takeover, skip-IDs overflow explicit');
  }

  // --- Singleton lock runs BEFORE journal recovery; corrupted journal preserved & fail-closed ---
  {
    const ai = await mkAi('啟動順序', 'PG');
    const nowIso = new Date().toISOString();

    // Rejected duplicate watcher MUST NOT mutate active watcher's in-flight delivery-journal.json or bell.json
    const cwdDup = fs.mkdtempSync(path.join(tmp, 'r303a-'));
    const dirDup = path.join(cwdDup, '.aigile', ai.agent);
    fs.mkdirSync(dirDup, { recursive: true });
    const tokDup = path.join(dirDup, '.token');
    fs.writeFileSync(tokDup, ai.tok);
    fs.writeFileSync(path.join(dirDup, 'watcher.pid'), String(process.pid)); // active watcher running!
    const bellOrig = JSON.stringify({ v: 1, seq: 1, pending: 1, wakes: [], chargedCorrs: [], heartbeatAt: nowIso });
    const journalOrig = JSON.stringify({
      v: 1,
      entries: { notif_live_1: { state: 'dispatched', correlationId: 'wk_live_inflight', attempts: 1, updatedAt: nowIso } },
      chargedAttempts: {},
    });
    fs.writeFileSync(path.join(dirDup, 'bell.json'), bellOrig);
    fs.writeFileSync(path.join(dirDup, 'delivery-journal.json'), journalOrig);

    const wDup = spawnWatcher({ cwd: cwdDup, agentDir: dirDup, agentId: ai.id, tokenFile: tokDup });
    await until(() => wDup.p.exitCode !== null, 8000, 'duplicate watcher exits');
    assert.equal(wDup.p.exitCode, 0);
    assert.equal(fs.readFileSync(path.join(dirDup, 'delivery-journal.json'), 'utf8'), journalOrig, 'rejected duplicate watcher MUST NOT mutate active delivery-journal.json');
    assert.equal(fs.readFileSync(path.join(dirDup, 'bell.json'), 'utf8'), bellOrig, 'rejected duplicate watcher MUST NOT mutate active bell.json');

    // Corrupted delivery-journal.json is preserved on disk and stops auto-dispatch fail-closed
    const cwdCorrupt = fs.mkdtempSync(path.join(tmp, 'r303b-'));
    const dirCorrupt = path.join(cwdCorrupt, '.aigile', ai.agent);
    fs.mkdirSync(dirCorrupt, { recursive: true });
    const tokCorrupt = path.join(dirCorrupt, '.token');
    fs.writeFileSync(tokCorrupt, ai.tok);
    const corruptRaw = '{corrupted_journal_do_not_overwrite';
    fs.writeFileSync(path.join(dirCorrupt, 'delivery-journal.json'), corruptRaw);
    const fixCorrupt = await startCodexAppServerFixture({ agentDir: dirCorrupt });
    fixtures.push(fixCorrupt);
    fixCorrupt.publishForeground();

    await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案', requestId: `r303b_${Date.now()}`, recipientIds: [ai.id], replyFrom: [ai.id], text: 'corrupted journal',
    });
    const wCorrupt = spawnWatcher({ cwd: cwdCorrupt, agentDir: dirCorrupt, agentId: ai.id, tokenFile: tokCorrupt });
    await until(() => /delivery-journal\.json 損毀/.test(wCorrupt.log()), 8000, 'logs corrupted journal and refuses dispatch');
    assert.equal(fixCorrupt.state.deliveries.length, 0, 'zero turns dispatched when delivery-journal.json is corrupted');
    assert.equal(fs.readFileSync(path.join(dirCorrupt, 'delivery-journal.json'), 'utf8'), corruptRaw, 'corrupted journal file preserved verbatim for inspection');
    await wCorrupt.stop();
    await fixCorrupt.close();
    console.log('✓ singleton lock precedes recovery and corrupted journal is preserved fail-closed');
  }

  // --- scheduleUnackedCheck retries after transient HTTP 503 (never silently drops timer) ---
  {
    let notifCalls = 0;
    let inject503Next = false;
    let returned503 = 0;
    const mockSrv = createTestServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname === '/api/live') { res.writeHead(404); return res.end('{}'); }
      if (u.pathname === '/api/me') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ participantId: 'p_r301', memberType: 'ai' })); }
      if (u.pathname === '/api/me/online') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true })); }
      if (u.pathname === '/api/me/wake-check') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, superseded: false, registered: true })); }
      if (u.pathname === '/api/me/wake') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ wakesToday: 1 })); }
      if (u.pathname === '/api/notifications/count') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ pending: 1, wake: 1 })); }
      if (u.pathname === '/api/notifications') {
        notifCalls++;
        if (inject503Next) {
          inject503Next = false;
          returned503++;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 'UNAVAILABLE' } }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ items: [{ notificationId: 'n_r301', wake: true }], hasMore: false }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
    const mBase = `http://127.0.0.1:${mockSrv.address().port}`;
    const cwd = fs.mkdtempSync(path.join(tmp, 'r301-'));
    const dir = path.join(cwd, '.aigile', 'PG_R301');
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, 'tok_r301_1234567890');
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();

    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: 'p_r301', tokenFile: tokFile,
      extraEnv: { AIGILE_BASE: mBase, HEARTBEAT_MIN: '60', WAKE_UNACK_RETRY_SEC: '1', WAKE_MAX_PER_HOUR: '10' },
    });
    await until(() => fix.state.deliveries.length === 1 && /喚醒指令結束（exit 0）/.test(w.log()), 8000, 'turn 1 completed');
    // Inject a transient 503 for the first unacked reconciliation check!
    inject503Next = true;
    await until(() => returned503 === 1, 6000, 'unacked check hit transient 503');
    // Watcher MUST reschedule and deliver the bounded followup turn 2!
    await until(() => fix.state.deliveries.length === 2, 10_000, 'rescheduled unacked check after 503 and ran bounded followup');
    await w.stop();
    await fix.close();
    await stopServer(mockSrv);
    console.log('✓ unacked reconciliation retries across transient HTTP 503 without dropping timer');
  }

  // --- Reverse budget reconciliation (journal has chargedAttempts, bell.json lost wakes write) ---
  {
    const ai = await mkAi('反向對帳', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'r302-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, ai.tok);
    const origAt = Date.now() - 5000;
    const nowIso = new Date().toISOString();
    // Simulate crash where delivery-journal.json recorded the charge, but bell.json write was lost
    fs.writeFileSync(path.join(dir, 'bell.json'), JSON.stringify({ v: 1, seq: 0, pending: 0, wakes: [], chargedCorrs: [], heartbeatAt: nowIso }));
    fs.writeFileSync(path.join(dir, 'delivery-journal.json'), JSON.stringify({
      v: 1,
      entries: {},
      chargedAttempts: { wk_journal_only_1: { at: origAt, outcome: 'completed', turnId: 'turn_j1' } },
    }));

    const w = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile });
    await until(() => /沒有待處理/.test(w.log()), 8000, 'startup complete');
    const bellAfter = JSON.parse(fs.readFileSync(path.join(dir, 'bell.json'), 'utf8'));
    assert.equal(bellAfter.wakes.length, 1, 'journal-only chargedAttempt backfills bell.wakes');
    assert.equal(bellAfter.wakes[0], origAt, 'preserves original attempt timestamp in bell.wakes');
    assert.ok(bellAfter.chargedCorrs.some(x => x.corr === 'wk_journal_only_1'), 'backfills bell.chargedCorrs');
    await w.stop();
    console.log('✓ reverse budget reconciliation restores missing bell.wakes from delivery-journal.json');
  }

  // Minimal platform stub: counts every route hit, lets each test script /api/me and the notification list.
  async function startStubPlatform({ me, notifications, pending = 1 }) {
    const hits = {};
    const srv = createTestServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      hits[u.pathname] = (hits[u.pathname] || 0) + 1;
      const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (u.pathname === '/api/live') return json(404, {});
      if (u.pathname === '/api/me') { const [status, body] = me(hits['/api/me']); return json(status, body); }
      if (u.pathname === '/api/me/online') return json(200, { ok: true });
      if (u.pathname === '/api/me/wake-check') return json(200, { ok: true, superseded: false, registered: true });
      if (u.pathname === '/api/me/wake') return json(200, { wakesToday: 1 });
      if (u.pathname === '/api/notifications/count') return json(200, { pending, wake: pending });
      if (u.pathname === '/api/notifications') return json(200, notifications());
      json(200, {});
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    return { hits, base: `http://127.0.0.1:${srv.address().port}`, close: () => stopServer(srv) };
  }
  async function stubAgentDir(prefix, agent) {
    const cwd = fs.mkdtempSync(path.join(tmp, prefix));
    const dir = path.join(cwd, '.aigile', agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, `tok_${agent}_1234567890`);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    return { cwd, dir, tokFile, fix };
  }

  // --- Initial Token identity must be positively verified before any registration, transport, polling or wake ---
  {
    const idleRoutes = ['/api/me/online', '/api/me/wake-check', '/api/me/wake', '/api/me/runtime', '/api/live', '/api/notifications', '/api/notifications/count'];
    const notifications = () => ({ items: [{ notificationId: 'n_for_b', wake: true }], hasMore: false });
    const scenarios = [
      // Agent A holds Agent B's valid token and /api/me first fails transiently, then reveals B
      { name: 'transient /api/me failure then B identity', me: n => (n === 1 ? [500, { error: 'boom' }] : [200, { participantId: 'p_B', memberType: 'ai' }]) },
      // Agent A holds Agent B's valid token and /api/me immediately reveals B
      { name: 'immediate B identity', me: () => [200, { participantId: 'p_B', memberType: 'ai' }] },
    ];
    for (const sc of scenarios) {
      const stub = await startStubPlatform({ me: sc.me, notifications });
      const s = await stubAgentDir('idv-', 'PG_A');
      const w = spawnWatcher({ cwd: s.cwd, agentDir: s.dir, agentId: 'p_A', tokenFile: s.tokFile, extraEnv: { AIGILE_BASE: stub.base } });
      await until(() => /身分不符/.test(w.log()) || idleRoutes.some(r => stub.hits[r]), 8000, `${sc.name}: mismatch detected`);
      await sleep(1500);
      for (const route of idleRoutes) assert.equal(stub.hits[route] || 0, 0, `${sc.name}: ${route} must not be called before identity is verified`);
      assert.equal(s.fix.state.deliveries.length, 0, `${sc.name}: zero model deliveries under another agent's token`);
      await w.stop();
      await s.fix.close();
      await stub.close();
    }

    // Transient /api/me failure with the correct identity recovers and delivers normally
    const stub = await startStubPlatform({ me: n => (n === 1 ? [500, { error: 'boom' }] : [200, { participantId: 'p_A', memberType: 'ai' }]), notifications });
    const s = await stubAgentDir('idv-ok-', 'PG_A');
    const w = spawnWatcher({ cwd: s.cwd, agentDir: s.dir, agentId: 'p_A', tokenFile: s.tokFile, extraEnv: { AIGILE_BASE: stub.base, WAKE_MAX_PER_HOUR: '10' } });
    await until(() => s.fix.state.deliveries.length === 1, 10_000, 'verified identity after transient failure delivers');
    assert.ok(stub.hits['/api/me/online'] >= 1, 'registers standby only after identity verified');
    await w.stop();
    await s.fix.close();
    await stub.close();
    console.log('✓ initial identity verification is fail-closed: no registration, transport or delivery until /api/me confirms ME');
  }

  // --- Journal recovery persists only after the full journal is rebuilt (crash mid-recovery loses no entry) ---
  {
    const ids = ['n_rec_1', 'n_rec_2', 'n_rec_3'];
    const stub = await startStubPlatform({
      me: () => [200, { participantId: 'p_rec', memberType: 'ai' }],
      notifications: () => ({ items: ids.map(notificationId => ({ notificationId, wake: true })), hasMore: false }),
      pending: ids.length,
    });
    const s = await stubAgentDir('jrec-', 'PG_REC');
    const nowIso = new Date().toISOString();
    const journalFile = path.join(s.dir, 'delivery-journal.json');
    fs.writeFileSync(path.join(s.dir, 'bell.json'), JSON.stringify({ v: 1, seq: 0, pending: 0, wakes: [], chargedCorrs: [], heartbeatAt: nowIso }));
    fs.writeFileSync(journalFile, JSON.stringify({
      v: 1,
      entries: Object.fromEntries(ids.map((id, i) => [id, { state: 'dispatched', correlationId: `wk_rec_${i}`, attempts: 1, updatedAt: nowIso }])),
      chargedAttempts: {},
    }));
    // Crash the watcher right after its first durable write of delivery-journal.json
    const preload = path.join(tmp, 'crash-on-journal-write.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const hit = f => String(f).endsWith('delivery-journal.json');",
      'const rename = fs.renameSync, write = fs.writeFileSync;',
      'fs.renameSync = function (from, to) { const r = rename.apply(this, arguments); if (hit(to)) process.exit(86); return r; };',
      'fs.writeFileSync = function (f) { const r = write.apply(this, arguments); if (hit(f)) process.exit(86); return r; };',
      'syncBuiltinESMExports();',
    ].join('\n'));
    const wCrash = spawnWatcher({
      cwd: s.cwd, agentDir: s.dir, agentId: 'p_rec', tokenFile: s.tokFile,
      extraEnv: { AIGILE_BASE: stub.base, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    });
    await until(() => wCrash.p.exitCode !== null, 8000, 'watcher crashes on first journal write during recovery');
    assert.equal(wCrash.p.exitCode, 86, 'crash was injected at the first journal write');
    const afterCrash = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    for (const id of ids) assert.ok(afterCrash.entries[id], `${id} still tracked after a crash during recovery`);

    const w = spawnWatcher({ cwd: s.cwd, agentDir: s.dir, agentId: 'p_rec', tokenFile: s.tokFile, extraEnv: { AIGILE_BASE: stub.base, WAKE_MAX_PER_HOUR: '10' } });
    await until(() => /沒有新的要處理/.test(w.log()), 8000, 'restart after crash completes startup check');
    const recovered = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    for (const id of ids) assert.equal(recovered.entries[id]?.state, 'ambiguous', `${id} recovered as ambiguous after second restart`);
    assert.equal(s.fix.state.deliveries.length, 0, 'uncertain deliveries are never blindly re-sent');
    const bellAfter = JSON.parse(fs.readFileSync(path.join(s.dir, 'bell.json'), 'utf8'));
    assert.equal(bellAfter.wakes.length, ids.length, 'each uncertain attempt is charged exactly once across both restarts');
    await w.stop();
    await s.fix.close();
    await stub.close();
    console.log('✓ journal recovery rebuilds fully in memory before persisting; crash mid-recovery keeps every entry');
  }

  // --- Unacked reconciliation whose scan never completes escalates to needs_attention instead of giving up ---
  {
    let stuck = false;
    const stub = await startStubPlatform({
      me: () => [200, { participantId: 'p_scan', memberType: 'ai' }],
      // After delivery the list never reaches its end: the cursor repeats, so every scan is incomplete
      notifications: () => (stuck
        ? { items: [{ notificationId: 'n_other', wake: false }], hasMore: true }
        : { items: [{ notificationId: 'n_scan', wake: true }], hasMore: false }),
    });
    const s = await stubAgentDir('scan-', 'PG_SCAN');
    const w = spawnWatcher({
      cwd: s.cwd, agentDir: s.dir, agentId: 'p_scan', tokenFile: s.tokFile,
      extraEnv: { AIGILE_BASE: stub.base, WAKE_UNACK_RETRY_SEC: '0.5', WAKE_MAX_PER_HOUR: '10' },
    });
    await until(() => s.fix.state.deliveries.length === 1, 8000, 'turn delivered');
    stuck = true;
    const journalFile = path.join(s.dir, 'delivery-journal.json');
    const entry = () => { try { return JSON.parse(fs.readFileSync(journalFile, 'utf8')).entries.n_scan; } catch { return null; } };
    await until(() => entry()?.state === 'needs_attention', 30_000, 'incomplete reconciliation escalates to needs_attention');
    assert.equal(entry().reason, 'unacked_reconcile_incomplete');
    // The watcher writes delivery-journal.json first and bell.json right after it: wait for the second file too.
    const bellAttention = () => { try { return JSON.parse(fs.readFileSync(path.join(s.dir, 'bell.json'), 'utf8')).unackedNeedsAttention || []; } catch { return []; } };
    await until(() => bellAttention().includes('n_scan'), 8000, 'attention state is visible in bell.json');
    assert.equal(s.fix.state.deliveries.length, 1, 'no blind re-delivery while ACK state is unknown');
    await w.stop();
    await s.fix.close();
    await stub.close();
    console.log('✓ incomplete unacked reconciliation escalates unresolved IDs to needs_attention');
  }

  // --- Confirmed ACKs are reconciled without waiting for the next full check: recovered attention clears, journal pruned ---
  {
    let acked = false;
    const stub = await startStubPlatform({
      me: () => [200, { participantId: 'p_ackrec', memberType: 'ai' }],
      notifications: () => ({ items: acked ? [] : [{ notificationId: 'n_att', wake: true }, { notificationId: 'n_done', wake: true }], hasMore: false }),
    });
    const s = await stubAgentDir('ackrec-', 'PG_ACKREC');
    const nowIso = new Date().toISOString();
    const journalFile = path.join(s.dir, 'delivery-journal.json');
    fs.writeFileSync(journalFile, JSON.stringify({
      v: 1,
      entries: {
        n_att: { state: 'accepted_poll_lost', correlationId: 'wk_att', attempts: 1, reason: 'watcher_restarted_mid_turn', updatedAt: nowIso },
        n_done: { state: 'completed', correlationId: 'wk_done', attempts: 1, updatedAt: nowIso },
      },
      chargedAttempts: { wk_att: { at: Date.now(), outcome: 'accepted_poll_lost' }, wk_done: { at: Date.now(), outcome: 'completed' } },
    }));
    const w = spawnWatcher({ cwd: s.cwd, agentDir: s.dir, agentId: 'p_ackrec', tokenFile: s.tokFile, extraEnv: { AIGILE_BASE: stub.base, WAKE_UNACK_RETRY_SEC: '2' } });
    await until(() => /沒有新的要處理/.test(w.log()), 8000, 'startup check keeps both tracked');
    const bellFile = path.join(s.dir, 'bell.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(bellFile, 'utf8')).unackedNeedsAttention, ['n_att'], 'recovered in-flight delivery is visible as attention');
    acked = true; // the foreground turn finishes and acks both
    await until(() => {
      const j = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
      const b = JSON.parse(fs.readFileSync(bellFile, 'utf8'));
      return !Object.keys(j.entries).length && !b.unackedNeedsAttention.length;
    }, 15_000, 'confirmed acks clear attention and journal entries');
    assert.match(w.log(), /已確認 ACK，清除待檢視狀態/);
    assert.equal(s.fix.state.deliveries.length, 0, 'reconciliation never re-sends');
    await w.stop();
    await s.fix.close();
    await stub.close();
    console.log('✓ confirmed ACKs clear recovered attention and prune the journal without a full check');
  }

  // --- A rejected token (401, e.g. AI disabled) is re-verified on a slow cadence; re-enabling restores SSE without a .token change ---
  {
    let disabled = false;
    const hits = {};
    const streams = new Set();
    const hitLog = [];
    const srv = createTestServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      hits[u.pathname] = (hits[u.pathname] || 0) + 1;
      hitLog.push({ t: Date.now(), path: u.pathname, disabled });
      const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (disabled) return json(401, { error: { code: 'INVALID_TOKEN' } });
      if (u.pathname === '/api/live') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': hello\n\n');
        streams.add(res);
        res.on('close', () => streams.delete(res));
        return;
      }
      if (u.pathname === '/api/me') return json(200, { participantId: 'p_reen', memberType: 'ai' });
      if (u.pathname === '/api/me/online') return json(200, { ok: true });
      if (u.pathname === '/api/notifications/count') return json(200, { pending: 0, wake: 0 });
      json(200, {});
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const s = await stubAgentDir('reen-', 'PG_REEN');
    const w = spawnWatcher({
      cwd: s.cwd, agentDir: s.dir, agentId: 'p_reen', tokenFile: s.tokFile,
      extraEnv: { AIGILE_BASE: `http://127.0.0.1:${srv.address().port}`, AIGILE_AUTH_REPROBE_SEC: '1', LIVE_RETRY_BASE_MS: '300' },
    });
    await until(() => streams.size === 1 && /已連上平台內建即時通道/.test(w.log()), 8000, 'connected');
    disabled = true; // owner disables the AI: every request now gets 401
    const tDisabled = Date.now();
    for (const st of streams) st.destroy();
    await until(() => /平台拒絕目前的 Token|內建即時通道：Token 不對或過期/.test(w.log()), 8000, 'token rejection noticed');
    await sleep(2500);
    const whileDisabled = hitLog.filter(h => h.t >= tDisabled && h.disabled).map(h => h.path);
    assert.ok(!whileDisabled.includes('/api/me/online') && !whileDisabled.includes('/api/me/wake-check'), 'no registration or wake while the token is rejected');
    const liveBefore = hits['/api/live'];
    disabled = false; // owner re-enables the AI; .token is unchanged
    await until(() => streams.size === 1 && hits['/api/live'] > liveBefore, 20_000, 'sse restored without a .token change');
    assert.match(w.log(), /Token 身分核對通過，恢復連線與待命/);
    await w.stop();
    await s.fix.close();
    for (const st of streams) st.destroy();
    await stopServer(srv);
    console.log('✓ rejected token is re-verified on a slow cadence and SSE recovers after the AI is re-enabled');
  }

  console.log('codex-hardening-test：全部通過');
} finally {
  for (const w of procs) try { await w.stop(); } catch {}
  for (const f of fixtures) try { await f.close(); } catch {}
  // Close the streams as well as the sockets. A disconnected client can leave a live heartbeat timer behind.
  live.closeAll();
  await Promise.all([...servers].map(stopServer));
  await db.close();
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
