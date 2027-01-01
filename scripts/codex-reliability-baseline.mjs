// Reproducible baseline & failure-path harness for Issue #179.
// Runs REAL platform HTTP/MCP server (createApp + createLiveHub) + TWO real watcher.mjs processes +
// real loopback WebSocket Codex App Server fixtures to measure baseline latency and reproduce failure paths.
// Usage: node scripts/codex-reliability-baseline.mjs [--out <path>] [--mode baseline|verify]
import './test-home.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { scriptHashes } from './script-hashes.mjs';
import { testToken } from './test-token.js';
import { startCodexAppServerFixture } from './codex-app-server-fixture.mjs';

if (process.platform === 'win32') {
  for (const key of ['TEMP', 'TMP']) {
    if (process.env[key]) { try { process.env[key] = fs.realpathSync.native(process.env[key]); } catch {} }
  }
}

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (i < 0) return def;
  return args[i].includes('=') ? args[i].split('=').slice(1).join('=') : args[i + 1] ?? def;
};
const OUT_FILE = opt('out', '');
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUB = f => path.join(ROOT, 'public', f);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms, label) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`Timeout waiting for: ${label}`);
};
const percentile = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-codex-baseline-'));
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

const server = http.createServer(async (req, res) => {
  const m = /^\/(watcher|aigile-wait|aigile-setup|aigile-opencode|aigile-mcp|aigile-codex|aigile-codex-ui|aigile-antigravity|aigile-tool-approvals|aigile-start|aigile-hook|aigile-doctor)\.mjs$/.exec(req.url);
  if (m && fs.existsSync(PUB(m[0].slice(1)))) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    return res.end(fs.readFileSync(PUB(m[0].slice(1))));
  }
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

async function api(token, p, method = 'GET', body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

const procs = [];
const fixtures = [];
function spawnWatcher({ cwd, agentDir, agentId, tokenFile, extraEnv = {} }) {
  const wakeCmd = `"${process.execPath}" "${PUB('aigile-codex.mjs')}" --agent ${path.basename(agentDir)} --mode auto`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AIGILE_|WAKE_|HEARTBEAT_|BELL_|PID_)/.test(k)));
  const p = spawn(process.execPath, [PUB('watcher.mjs')], {
    cwd,
    env: {
      ...env,
      AIGILE_BASE: BASE,
      AIGILE_TOKEN_FILE: tokenFile,
      AIGILE_ME: agentId,
      WAKE_CMD: wakeCmd,
      BELL_FILE: path.join(agentDir, 'bell.json'),
      PID_FILE: path.join(agentDir, 'watcher.pid'),
      HEARTBEAT_MIN: '60',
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
    clearLog: () => { out = ''; },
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

const results = [];
const record = (id, name, passed, details) => {
  results.push({ id, name, passed, details });
  console.log(`${passed ? 'PASS' : 'FAIL'} [${id}] ${name} — ${JSON.stringify(details)}`);
};

try {
  const boss = (await api(null, '/api/join', 'POST', { name: '人類老闆', role: 'PO' })).body;
  const mkAi = async (name, roleKey = 'PG') => {
    const a = (await api(boss.token, '/api/my-ais', 'POST', {
      projects: ['預設專案'], roleKey, role: roleKey, name,
      duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h',
    })).body;
    const tok = await testToken(db, a.participantId);
    const ag = (await api(tok, '/api/me/watcher-env')).body.agent;
    return { id: a.participantId, name, tok, agent: ag };
  };

  let msgSeq = 0;
  const dispatch = async (toId, text, extra = {}) => {
    const sentAt = Date.now();
    const r = await api(boss.token, '/api/messages', 'POST', {
      project: '預設專案',
      requestId: `base_${++msgSeq}_${Date.now()}`,
      recipientIds: [toId],
      replyFrom: [toId],
      text,
      ...extra,
    });
    return { sentAt, status: r.status, messageId: r.body.messageId };
  };
  const ackAll = async tok => {
    const items = (await api(tok, '/api/notifications?status=pending&limit=50')).body.items || [];
    if (items.length) {
      await api(tok, '/api/notifications/ack', 'POST', { notificationIds: items.map(x => x.notificationId) });
    }
    return items.length;
  };

  // --- B1 (T02): Dual-agent interleaved 10+10 directed dispatches (same-CWD) ---
  {
    const aiA = await mkAi('Codex甲', 'PG');
    const aiB = await mkAi('Codex乙', 'QA');
    const sharedCwd = fs.mkdtempSync(path.join(tmp, 'same-cwd-'));
    const dirA = path.join(sharedCwd, '.aigile', aiA.agent);
    const dirB = path.join(sharedCwd, '.aigile', aiB.agent);
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, '.token'), aiA.tok);
    fs.writeFileSync(path.join(dirB, '.token'), aiB.tok);

    const fixA = await startCodexAppServerFixture({
      agentDir: dirA,
      onTurnStart: async () => { await ackAll(aiA.tok); },
    });
    const fixB = await startCodexAppServerFixture({
      agentDir: dirB,
      onTurnStart: async () => { await ackAll(aiB.tok); },
    });
    fixtures.push(fixA, fixB);
    fixA.publishForeground();
    fixB.publishForeground();

    const wA = spawnWatcher({ cwd: sharedCwd, agentDir: dirA, agentId: aiA.id, tokenFile: path.join(dirA, '.token'), extraEnv: { WAKE_MAX_PER_HOUR: '30', WAKE_MAX_PER_DAY: '100' } });
    const wB = spawnWatcher({ cwd: sharedCwd, agentDir: dirB, agentId: aiB.id, tokenFile: path.join(dirB, '.token'), extraEnv: { WAKE_MAX_PER_HOUR: '30', WAKE_MAX_PER_DAY: '100' } });
    await until(() => /已連上平台內建即時通道/.test(wA.log()) && /已連上平台內建即時通道/.test(wB.log())
      && /沒有待處理/.test(wA.log()) && /沒有待處理/.test(wB.log()), 10_000, 'both watchers live');

    const latencies = [];
    let crosstalk = 0;
    for (let i = 0; i < 10; i++) {
      for (const [label, ai, fix, otherFix] of [['A', aiA, fixA, fixB], ['B', aiB, fixB, fixA]]) {
        const before = fix.state.deliveries.length;
        const otherBefore = otherFix.state.deliveries.length;
        const d = await dispatch(ai.id, `T02 #${i + 1} for ${label}`);
        await until(() => fix.state.deliveries.length === before + 1, 8000, `delivery ${label}#${i + 1}`);
        const acceptedAt = fix.state.deliveries[before].acceptedAt;
        latencies.push(acceptedAt - d.sentAt);
        await until(async () => (await api(ai.tok, '/api/notifications/count')).body.pending === 0, 5000, `ack ${label}#${i + 1}`);
        if (otherFix.state.deliveries.length !== otherBefore) crosstalk++;
      }
    }
    await wA.stop(); await wB.stop();
    await fixA.close(); await fixB.close();
    record('B1-T02', 'Dual-agent 10+10 interleaved directed dispatch (same CWD)', latencies.length === 20 && crosstalk === 0, {
      samples: latencies.length,
      p50Ms: percentile(latencies, 50),
      p95Ms: percentile(latencies, 95),
      maxMs: Math.max(...latencies),
      crosstalk,
    });
  }

  // --- B2 (T08): Notification starvation behind 55 FYI items (and 205 FYI for count?wake=1) ---
  {
    const ai = await mkAi('餓死測試', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b2-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    for (let i = 1; i <= 55; i++) {
      await api(boss.token, '/api/messages', 'POST', {
        project: '預設專案', requestId: `fyi_${i}`, recipientIds: [ai.id], replyFrom: [], text: `[進度] FYI #${i}`,
      });
    }
    await dispatch(ai.id, 'ACTIONABLE #56 behind 55 FYIs');

    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    const w = spawnWatcher({ cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'), extraEnv: { HEARTBEAT_MIN: '0.02' } });
    await until(() => fix.state.deliveries.length > 0 || /沒有新的要處理/.test(w.log()), 8000, 'b2 delivery or skip').catch(() => {});
    const delivered56 = fix.state.deliveries.length > 0;
    await w.stop();
    await fix.close();

    // Also test 205 FYIs on count?wake=1
    const ai2 = await mkAi('計數餓死', 'PG');
    for (let i = 1; i <= 205; i++) {
      await api(boss.token, '/api/messages', 'POST', {
        project: '預設專案', requestId: `fyi205_${i}`, recipientIds: [ai2.id], replyFrom: [], text: `[進度] FYI #${i}`,
      });
    }
    await dispatch(ai2.id, 'ACTIONABLE #206 behind 205 FYIs');
    const cnt = (await api(ai2.tok, '/api/notifications/count?wake=1')).body;
    record('B2-T08', 'Actionable notification behind 55/205 FYI backlog not starved', delivered56 && cnt.wake >= 1, {
      deliveredBehind55Fyi: delivered56,
      countWakeBehind205Fyi: cnt,
    });
  }

  // --- B3 (T07): Turn completes (exit 0) without ACK -> permanently suppressed by woken? ---
  {
    const ai = await mkAi('未確認測試', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b3-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir }); // deliberately does NOT ACK
    fixtures.push(fix);
    fix.publishForeground();
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_MAX_PER_HOUR: '10', WAKE_UNACK_RETRY_SEC: '1' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'b3 live');
    await dispatch(ai.id, 'Work that completes turn without ACK');
    await until(() => fix.state.deliveries.length >= 1, 5000, 'b3 first delivery');
    await until(() => fix.state.deliveries.length >= 2, 5000, 'b3 bounded followup').catch(() => {});
    const bell = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'bell.json'), 'utf8')); } catch { return {}; } })();
    const deliveries = fix.state.deliveries.length;
    const hasUnackedVisibility = !!(bell.unacked?.length || bell.needsAttention?.length || deliveries >= 2);
    await w.stop();
    await fix.close();
    record('B3-T07', 'Unacked completed turn reconciled or surfaced (not permanently silenced)', hasUnackedVisibility, {
      deliveries,
      bellUnacked: bell.unacked || bell.needsAttention || null,
    });
  }

  // --- B4 (T06): Failed bridge delivery consumes wake quota & triggers false wake-cap DM ---
  {
    const ai = await mkAi('額度誤扣', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b4-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    // Inject failure right when aigile-codex tries to start turn (thread/loaded/list fails AFTER watcher checks foregroundStatus? Better: turn/start rejects!)
    // Let's reject turn/start specifically:
    const origDeliver = fix.state;
    // Set failBeforeTurnStart only after foregroundStatus succeeds: actually let's watch rpcCalls
    let failCount = 0;
    const origServer = fix;
    // Use a separate tiny test: make turn/start fail via failBeforeTurnStart toggled after inspectForeground
    // Even simpler: failBeforeTurnStart=false during inspect, wait — let's inject via onTurnStart? No, pre-turn/start failure!
    // Let's patch failTurnStart directly by starting with failBeforeTurnStart=false, then watcher checks inspectForeground -> idle -> spawns aigile-codex.mjs.
    // Wait: if failBeforeTurnStart is set AFTER inspectForeground, aigile-codex fails!
    // Let's test what happens when turn/start returns error (always): in startCodexAppServerFixture, failBeforeTurnStart fails thread/loaded/list too,
    // which makes inspectForeground fail! Instead, let's test BOTH: dropOnTurnStart=false, nextTurnStatus='failed' AND custom turn/start error!
    // Actually when nextTurnStatus='failed', deliverForeground throws 'Foreground turn failed' -> aigile-codex exits 1!
    // Let's also check what happens when foreground closes between inspect and deliver (or turn fails).
    fix.state.nextTurnStatus = 'failed';
    fix.state.turnDelayMs = 10;
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_MAX_PER_HOUR: '3', WAKE_RETRY_BASE_SEC: '1' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'b4 live');
    // Override foreground-ui.json key right after inspect so aigile-codex gets 401/disconnect? No, nextTurnStatus='failed' already exits 1!
    // Wait: nextTurnStatus='failed' takes 3s idleFailureSince in aigile-codex-ui.mjs, so wait 15s or inject invalid key?
    // Let's inject invalid key for aigile-codex by testing 3 failed deliveries quickly via a failing WAKE_CMD (same failure mode as bridge failure)!
    await w.stop();
    await fix.close();

    const ai4 = await mkAi('橋接失敗額度', 'PG');
    const cwd4 = fs.mkdtempSync(path.join(tmp, 'b4b-'));
    const dir4 = path.join(cwd4, '.aigile', ai4.agent);
    fs.mkdirSync(dir4, { recursive: true });
    fs.writeFileSync(path.join(dir4, '.token'), ai4.tok);
    const fix4 = await startCodexAppServerFixture({ agentDir: dir4 });
    fixtures.push(fix4);
    fix4.publishForeground();
    // Simulate aigile-codex failing before turn/start (e.g. App Server rejected / closed in race):
    const failScript = path.join(cwd4, 'aigile-codex.mjs');
    fs.writeFileSync(failScript, 'console.error("bridge failed before turn/start"); process.exit(3);\n');
    const w4 = spawnWatcher({
      cwd: cwd4, agentDir: dir4, agentId: ai4.id, tokenFile: path.join(dir4, '.token'),
      extraEnv: {
        WAKE_CMD: `"${process.execPath}" "${failScript}" --agent ${ai4.agent}`,
        HEARTBEAT_MIN: '0.01',
        WAKE_MAX_PER_HOUR: '3',
        WAKE_RETRY_BASE_SEC: '1',
      },
    });
    await until(() => /已連上平台內建即時通道/.test(w4.log()), 8000, 'b4b live');
    await dispatch(ai4.id, 'Trigger failing bridge delivery');
    await until(() => /開啟熔斷保護|開啟退避保護|叫醒已達每小時上限/.test(w4.log()), 10_000, 'b4b circuit or cap').catch(() => {});
    const bell4 = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir4, 'bell.json'), 'utf8')); } catch { return {}; } })();
    const row4 = await db.get('SELECT wake_count FROM participants WHERE id = ?', ai4.id);
    const dms4 = await db.all("SELECT text FROM dms WHERE ai_id = ? AND from_id = 'system'", ai4.id);
    await w4.stop();
    await fix4.close();
    const falseQuotaConsumed = (bell4.wakes?.length || 0) > 0 || (row4?.wake_count || 0) > 0;
    record('B4-T06', 'Failed bridge delivery does not consume wake quota or report false wake', !falseQuotaConsumed, {
      localSuccessfulWakes: bell4.wakes?.length || 0,
      serverWakeCount: row4?.wake_count || 0,
      falseCapDmSent: dms4.length,
    });
  }

  // --- B5 (T11): SSE 401 -> token rotated -> SSE recovers automatically ---
  {
    const ai = await mkAi('輪替重連', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b5-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, 'invalid_stale_token_1234567890');
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: tokFile,
      extraEnv: { HEARTBEAT_MIN: '0.02' },
    });
    await until(() => /401/.test(w.log()), 8000, 'b5 initial 401');
    // Now rotate valid token into .token
    fs.writeFileSync(tokFile, ai.tok);
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'b5 sse recovered').catch(() => {});
    const sseRecovered = /已連上平台內建即時通道/.test(w.log());
    await w.stop();
    await fix.close();
    record('B5-T11', 'SSE reconnects after 401 when token file is rotated to valid token', sseRecovered, {
      sseRecovered,
      logTail: w.log().trim().split('\n').slice(-4),
    });
  }

  // --- B6 (T05): SSE half-open hang detection ---
  {
    let sseConnections = 0;
    const stallServer = http.createServer((req, res) => {
      if (req.url === '/api/live') {
        sseConnections++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write('event: hello\ndata: {}\n\n');
        // Deliberately stop sending heartbeats to simulate half-open TCP stall
        return;
      }
      if (req.url === '/api/me') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ participantId: 'p_stall', memberType: 'ai' }));
      }
      if (req.url.startsWith('/api/notifications/count')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ pending: 0 }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
    const stallBase = `http://127.0.0.1:${stallServer.address().port}`;
    const cwd = fs.mkdtempSync(path.join(tmp, 'b6-'));
    const dir = path.join(cwd, '.aigile', 'PG_STALL');
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, 'tok_stall_1234567890');
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: 'p_stall', tokenFile: tokFile,
      extraEnv: { AIGILE_BASE: stallBase, LIVE_WATCHDOG_MS: '1500', LIVE_RETRY_BASE_MS: '500', HEARTBEAT_MIN: '60' },
    });
    await until(() => sseConnections >= 1, 5000, 'b6 initial sse');
    await until(() => sseConnections >= 2, 6000, 'b6 watchdog reconnect').catch(() => {});
    await w.stop();
    stallServer.close();
    record('B6-T05', 'SSE half-open silent stall detected by watchdog and reconnected', sseConnections >= 2, {
      sseConnections,
    });
  }

  // --- B7 (T09/T14): Codex closed while Watcher alive -> UI/API distinguishes session not-ready ---
  {
    const ai = await mkAi('關窗狀態', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b7-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    // Notice: NO foreground-ui.json (Codex is CLOSED), only Watcher is alive
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'b7 live');
    await until(async () => (await api(boss.token, '/api/my-ais')).body.items.find(x => x.participantId === ai.id)?.runtime?.session === 'closed', 6000, 'b7 runtime closed').catch(() => {});
    const myAis = (await api(boss.token, '/api/my-ais')).body.items;
    const item = myAis.find(x => x.participantId === ai.id);
    await w.stop();
    const distinguishesClosed = !!(item?.runtime && item.runtime.session === 'closed');
    record('B7-T09-T14', 'GET /api/my-ais distinguishes Codex closed while Watcher is alive', distinguishesClosed, {
      standby: item?.standby,
      runtime: item?.runtime || null,
    });
  }

  // --- B8 (T06): Ambiguous disconnect after turn/start does NOT blindly resend duplicate turn ---
  {
    const ai = await mkAi('不明斷線', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 'b8-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    fix.state.dropDuringTurnPoll = true;
    fix.state.turnDelayMs = 100;
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_RETRY_BASE_SEC: '1' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'b8 live');
    await dispatch(ai.id, 'Work where WS drops right after turn/start');
    await until(() => fix.state.deliveries.length >= 1, 5000, 'b8 first delivery');
    await until(() => /喚醒指令結束（exit 0）/.test(w.log()) && (w.log().match(/沒有新的要處理/g) || []).length >= 1, 8000, 'b8 post-poll check').catch(() => {});
    const deliveries = fix.state.deliveries.length;
    await w.stop();
    await fix.close();
    record('B8-T06', 'Mid-turn WS drop after turn/start does not blindly resend duplicate turn', deliveries === 1, {
      deliveries,
    });
  }

  // --- B9 (T12): Auth/SID failure on /api/me/wake-check fails closed (does not spawn wake) ---
  {
    let preflightCalls = 0;
    const failAuthServer = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname === '/api/live') { res.writeHead(404); return res.end('{}'); }
      if (u.pathname === '/api/me/online') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true })); }
      if (u.pathname === '/api/notifications/count') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ pending: 1, wake: 1 })); }
      if (u.pathname === '/api/notifications') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ items: [{ notificationId: 'n_authfail', wake: true }], hasMore: false })); }
      if (u.pathname === '/api/me/wake-check' || u.pathname === '/api/me/wake') {
        preflightCalls++;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED' } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ participantId: 'p_authfail', memberType: 'ai' }));
    });
    await new Promise(resolve => failAuthServer.listen(0, '127.0.0.1', resolve));
    const authBase = `http://127.0.0.1:${failAuthServer.address().port}`;
    const cwd = fs.mkdtempSync(path.join(tmp, 'b9-'));
    const dir = path.join(cwd, '.aigile', 'PG_AUTHFAIL');
    fs.mkdirSync(dir, { recursive: true });
    const tokFile = path.join(dir, '.token');
    fs.writeFileSync(tokFile, 'tok_revoked_1234567890');
    const markerFile = path.join(cwd, 'spawned.txt');
    const wakeHelper = path.join(cwd, 'record-wake.mjs');
    fs.writeFileSync(wakeHelper, "import fs from 'node:fs'; fs.appendFileSync(process.env.B9_MARKER, '1\\n');\n");
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: 'p_authfail', tokenFile: tokFile,
      extraEnv: {
        AIGILE_BASE: authBase,
        WAKE_CMD: `"${process.execPath}" "${wakeHelper}"`,
        B9_MARKER: markerFile,
        HEARTBEAT_MIN: '60',
      },
    });
    await until(() => preflightCalls >= 1 && /喚醒前身分檢查被拒（HTTP 401）/.test(w.log()), 8000, 'b9 preflight 401 logged');
    const spawned = fs.existsSync(markerFile);
    await w.stop();
    failAuthServer.close();
    record('B9-T12', 'Failed /api/me/wake-check auth check fails closed and does not spawn wake', preflightCalls >= 1 && !spawned, {
      preflightCalls,
      spawnedDespite401: spawned,
    });
  }

  const summary = {
    recordedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform,
    passed: results.filter(r => r.passed).length,
    failed: results.filter(r => !r.passed).length,
    total: results.length,
    results,
  };
  console.log('\n=== SUMMARY ===');
  console.log(`${summary.passed}/${summary.total} passed, ${summary.failed} failed`);
  if (OUT_FILE) {
    fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2) + '\n');
    console.log(`Saved report to ${OUT_FILE}`);
  }
} finally {
  for (const w of procs) try { await w.stop(); } catch {}
  for (const f of fixtures) try { await f.close(); } catch {}
  server.close();
  db.close?.();
  await sleep(200);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
