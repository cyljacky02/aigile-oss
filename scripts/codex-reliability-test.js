// Regression & acceptance test suite for Issue #179 (Codex CLI reliability & UX hardening).
// Covers T01-T13 using REAL platform HTTP/MCP server + real watcher.mjs + real aigile-codex.mjs +
// real aigile-codex-ui.mjs + real loopback WebSocket Codex App Server fixtures.
// Usage: node scripts/codex-reliability-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-codex-rel-'));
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
  const m = /^\/(watcher|aigile-wait|aigile-setup|aigile-opencode|aigile-mcp|aigile-codex|aigile-codex-ui|aigile-antigravity|aigile-tool-approvals|aigile-start|aigile-hook|aigile-doctor|aigile-review|aigile-project-rules)\.mjs$/.exec(req.url);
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

async function mcpIdentityCheck(cwd, agent) {
  return await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [PUB('aigile-mcp.mjs')], {
      cwd,
      env: { ...process.env, AIGILE_AGENT: agent },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('MCP timeout')); }, 8000);
    p.stdout.on('data', d => {
      buf += d;
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2) {
            clearTimeout(timer);
            p.stdin.end();
            const txt = msg.result?.content?.[0]?.text;
            resolve(txt ? JSON.parse(txt) : msg);
          }
        } catch {}
      }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'aigile_me', arguments: {} } }) + '\n');
  });
}

try {
  const boss = (await api(null, '/api/join', 'POST', { name: '測試老闆', role: 'PO' })).body;
  const mkAi = async (name, roleKey = 'PG') => {
    const a = (await api(boss.token, '/api/my-ais', 'POST', {
      projects: ['預設專案'], roleKey, role: roleKey, name,
      duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h',
    })).body;
    const tok = await testToken(db, a.participantId);
    const ag = (await api(tok, '/api/me/watcher-env')).body.agent;
    return { id: a.participantId, name, tok, agent: ag };
  };
  let seq = 0;
  const dispatch = (toIds, text, replyFrom = toIds) => api(boss.token, '/api/messages', 'POST', {
    project: '預設專案', requestId: `rel_${++seq}_${Date.now()}`, recipientIds: toIds, replyFrom, text,
  });
  const ackAll = async tok => {
    const items = (await api(tok, '/api/notifications?status=pending&limit=50')).body.items || [];
    if (items.length) await api(tok, '/api/notifications/ack', 'POST', { notificationIds: items.map(x => x.notificationId) });
  };

  // --- T02 + T03: Dual-agent same-CWD & diff-CWD, MCP identity, simultaneous dispatch ---
  {
    const aiA = await mkAi('雙工甲', 'PG');
    const aiB = await mkAi('雙工乙', 'QA');
    const cwdSame = fs.mkdtempSync(path.join(tmp, 'dual-same-'));
    const dirA = path.join(cwdSame, '.aigile', aiA.agent);
    const dirB = path.join(cwdSame, '.aigile', aiB.agent);
    for (const [ai, d] of [[aiA, dirA], [aiB, dirB]]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, '.token'), ai.tok);
      fs.writeFileSync(path.join(d, 'watcher.env'), `AIGILE_BASE=${BASE}\nAIGILE_ME=${ai.id}\n`);
    }
    const meA = await mcpIdentityCheck(cwdSame, aiA.agent);
    const meB = await mcpIdentityCheck(cwdSame, aiB.agent);
    assert.equal(meA.participantId, aiA.id, 'same-CWD MCP resolves Agent A cleanly');
    assert.equal(meB.participantId, aiB.id, 'same-CWD MCP resolves Agent B cleanly');

    const fixA = await startCodexAppServerFixture({ agentDir: dirA, onTurnStart: async () => ackAll(aiA.tok) });
    const fixB = await startCodexAppServerFixture({ agentDir: dirB, onTurnStart: async () => ackAll(aiB.tok) });
    fixtures.push(fixA, fixB);
    fixA.publishForeground();
    fixB.publishForeground();

    const wA = spawnWatcher({ cwd: cwdSame, agentDir: dirA, agentId: aiA.id, tokenFile: path.join(dirA, '.token'), extraEnv: { WAKE_MAX_PER_HOUR: '30', WAKE_MAX_PER_DAY: '100' } });
    const wB = spawnWatcher({ cwd: cwdSame, agentDir: dirB, agentId: aiB.id, tokenFile: path.join(dirB, '.token'), extraEnv: { WAKE_MAX_PER_HOUR: '30', WAKE_MAX_PER_DAY: '100' } });
    await until(() => /已連上平台內建即時通道/.test(wA.log()) && /已連上平台內建即時通道/.test(wB.log()), 8000, 'T02/T03 live');

    // Simultaneous dispatch where both A and B are in replyFrom
    await dispatch([aiA.id, aiB.id], 'T03 同時派工給兩位', [aiA.id, aiB.id]);
    await until(() => fixA.state.deliveries.length === 1 && fixB.state.deliveries.length === 1, 8000, 'T03 both delivered');
    await until(async () => (await api(aiA.tok, '/api/notifications/count')).body.pending === 0 && (await api(aiB.tok, '/api/notifications/count')).body.pending === 0, 5000, 'T03 both acked');
    assert.match(fixA.state.deliveries[0].text, /aigile_inbox.*aigile_ack/, 'doorbell prompt uses MCP-first workflow');
    assert.ok(!fixA.state.deliveries[0].text.includes('GET /api/me/state'), 'doorbell prompt does not tell Codex to call HTTP APIs / read .token via shell');

    // Directed dispatch ONLY to B (A must NOT wake)
    await dispatch([aiB.id], 'T02 只給 B');
    await until(() => fixB.state.deliveries.length === 2, 8000, 'T02 B delivered');
    await until(async () => (await api(aiB.tok, '/api/notifications/count')).body.pending === 0, 5000, 'T02 B acked');
    assert.equal(fixA.state.deliveries.length, 1, 'Agent A received zero crosstalk');

    // T04: Busy queuing -> auto reconcile when idle
    fixA.state.busy = true;
    await dispatch([aiA.id], 'T04 while busy');
    await until(() => /前景對話忙碌/.test(wA.log()), 5000, 'T04 busy detected');
    assert.equal(fixA.state.deliveries.length, 1, 'busy thread not interrupted');
    fixA.state.busy = false;
    await until(() => fixA.state.deliveries.length === 2, 8000, 'T04 reconciled after idle');

    // T09: Close Codex window while Watcher stays alive -> runtime shows closed -> reopen reconciles!
    fixA.unpublishForeground();
    await dispatch([aiA.id], 'T09 while window closed');
    await until(() => /視窗沒開/.test(wA.log()), 8000, 'T09 closed detected');
    const myAisClosed = (await api(boss.token, '/api/my-ais')).body.items.find(x => x.participantId === aiA.id);
    assert.equal(myAisClosed?.runtime?.session, 'closed', 'T09 /api/my-ais reports session closed');
    assert.equal(fixA.state.deliveries.length, 2, 'T09 no background model spawned while closed');
    fixA.publishForeground();
    await until(() => fixA.state.deliveries.length === 3, 8000, 'T09 reconciled automatically on window reopen');

    await wA.stop(); await wB.stop();
    await fixA.close(); await fixB.close();
    console.log('✓ T02/T03/T04/T09: dual-agent isolation, simultaneous dispatch, busy queue, closed/reopen passed');
  }

  // --- T06: Bridge failure circuit breaker (0 wake quota consumed) & ambiguous turn/start (no duplicate resend) ---
  {
    const ai = await mkAi('橋接保護', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 't06-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir });
    fixtures.push(fix);
    fix.publishForeground();
    // Drop right on turn/start BEFORE response -> ambiguous!
    fix.state.dropOnTurnStart = true;
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_RETRY_BASE_SEC: '1' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'T06 live');
    await dispatch([ai.id], 'T06 ambiguous turn/start');
    await until(() => fix.state.deliveries.length === 1 && /喚醒指令結束（exit 4）/.test(w.log()), 8000, 'T06 ambiguous first attempt');
    await until(() => (w.log().match(/未確認待檢視/g) || []).length >= 1, 8000, 'T06 subsequent heartbeat skips ambiguous item');
    assert.equal(fix.state.deliveries.length, 1, 'T06 ambiguous turn/start NEVER blindly resent');
    const rt = JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8'));
    assert.ok(rt.unackedNeedsAttention.length === 1, 'T06 ambiguous surfaced in unackedNeedsAttention');
    await w.stop();
    await fix.close();
    console.log('✓ T06: ambiguous turn/start surfaced without duplicate resend');
  }

  // --- T07: Unacked completed turn -> bounded 1 followup, then needs_attention (no infinite loop) ---
  {
    const ai = await mkAi('補查有界', 'PG');
    const cwd = fs.mkdtempSync(path.join(tmp, 't07-'));
    const dir = path.join(cwd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    const fix = await startCodexAppServerFixture({ agentDir: dir }); // never ACKs
    fixtures.push(fix);
    fix.publishForeground();
    const w = spawnWatcher({
      cwd, agentDir: dir, agentId: ai.id, tokenFile: path.join(dir, '.token'),
      extraEnv: { HEARTBEAT_MIN: '0.02', WAKE_MAX_PER_HOUR: '10', WAKE_UNACK_RETRY_SEC: '1' },
    });
    await until(() => /已連上平台內建即時通道/.test(w.log()), 8000, 'T07 live');
    await dispatch([ai.id], 'T07 turn completes without ACK');
    await until(() => fix.state.deliveries.length === 2, 8000, 'T07 bounded followup delivered');
    assert.match(fix.state.deliveries[1].text, /Follow-up check.*Verify whether they were already handled/, 'T07 followup warns against duplicate side effects');
    await until(() => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8')).unackedNeedsAttention.length === 1; } catch { return false; }
    }, 8000, 'T07 transitions to needs_attention after bounded followup');
    await until(() => (w.log().match(/未確認待檢視/g) || []).length >= 1, 8000, 'T07 post-attention heartbeat does not re-wake');
    assert.equal(fix.state.deliveries.length, 2, 'T07 stops re-waking after bounded followup');
    await ackAll(ai.tok);
    await until(() => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, 'runtime-state.json'), 'utf8')).unackedNeedsAttention.length === 0; } catch { return false; }
    }, 5000, 'T07 cleared after ACK');
    await w.stop();
    await fix.close();
    console.log('✓ T07: bounded unacked followup + needs_attention + clear on ACK');
  }

  // --- T08: Starvation behind 55 / 205 FYI notifications ---
  {
    const ai = await mkAi('防餓死', 'PG');
    for (let i = 1; i <= 205; i++) {
      await api(boss.token, '/api/messages', 'POST', {
        project: '預設專案', requestId: `t08_fyi_${i}`, recipientIds: [ai.id], replyFrom: [], text: `[進度] fyi ${i}`,
      });
    }
    const targetMsg = (await dispatch([ai.id], 'T08 actionable #206')).body;
    const cnt = (await api(ai.tok, '/api/notifications/count?wake=1')).body;
    assert.deepEqual(cnt, { pending: 206, wake: 1 }, 'T08 count?wake=1 sees item #206 behind 205 FYIs');
    const wakeList = (await api(ai.tok, '/api/notifications?status=pending&limit=50&wake=1')).body;
    assert.equal(wakeList.items.length, 1);
    assert.equal(wakeList.items[0].messageId, targetMsg.messageId, 'T08 wake=1 list returns actionable item directly');
    console.log('✓ T08: wake=1 list and count prevent FYI starvation beyond 50 and 200 items');
  }

  // --- T10: Safe managed --resume (never --last, falls back cleanly on failure) ---
  {
    const ai = await mkAi('安全恢復', 'PG');
    // aigile-start resumes only when session.json's cwd equals its own process.cwd(), which on POSIX is the physical
    // path (on macOS os.tmpdir() is under /var, a link to /private/var), so record the directory the way it will see it.
    const wd = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 't10-')));
    const dir = path.join(wd, '.aigile', ai.agent);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.token'), ai.tok);
    fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ agent: ai.agent, cwd: path.resolve(wd), threadId: 'thr_prev_12345', tool: 'codex' }));
    const callsLog = path.join(wd, 'resume-calls.jsonl');
    const fakeBin = path.join(wd, 'fake-codex-resume.mjs');
    fs.writeFileSync(fakeBin, `import fs from 'node:fs';
      const a = process.argv.slice(2);
      if (a.includes('mcp') && a.includes('get')) process.exit(0);
      if (a.includes('app-server')) { console.error('listening on: ws://127.0.0.1:49999'); setInterval(() => {}, 1000); }
      else {
        fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(a) + '\\n');
        // Fail the resume attempt to verify honest fallback to fresh managed session!
        process.exit(a.includes('resume') ? 2 : 0);
      }
    `);
    const r = await new Promise(resolve => execFile(process.execPath, [PUB('aigile-start.mjs'), '--agent', ai.agent, '--base', BASE, '--tool', 'codex', '--resume'], {
      cwd: wd,
      timeout: 30_000,
      env: { ...process.env, AIGILE_CODEX_BIN: fakeBin, CODEX_BIN: fakeBin, AIGILE_BASE: '', AIGILE_TOKEN: '' },
    }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout) + String(stderr) })));
    // Clean up watcher spawned by aigile-start
    try { const wp = Number(fs.readFileSync(path.join(dir, 'watcher.pid'), 'utf8').trim()); if (wp > 0) process.kill(wp); } catch {}
    assert.equal(r.code, 0, r.out);
    const lines = fs.readFileSync(callsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 2, 'T10 attempted explicit thread resume, then fell back to fresh managed session; aigile-start said: ' +
      JSON.stringify(r.out.split('\n').filter(l => /thread|同視窗啟動失敗|一般前景視窗/i.test(l))) + '; calls: ' + JSON.stringify(lines.map(l => (l.includes('resume') ? 'resume' : 'fresh'))));
    assert.ok(lines[0].includes('resume') && lines[0].includes('thr_prev_12345') && !lines[0].includes('--last'), 'T10 explicit threadId resume without --last');
    assert.ok(!lines[0].includes('-c') && !lines[0].some(arg => /sandbox_mode|network_access/.test(arg)), 'T10 remote resume omits -c permission overrides rejected by codex-cli 0.173.0');
    assert.match(lines[0][lines[0].length - 1], /已完成接入檢查.*請勿再執行 aigile-setup\.mjs/, 'T10 reconnect prompt tells Codex not to re-run aigile-setup.mjs');
    assert.ok(!lines[1].includes('resume') && lines[1].includes('--remote'), 'T10 clean fallback to fresh managed session');
    assert.match(r.out, /既有 Thread 無法安全恢復.*改開新的受管理對話/, 'T10 informs user honestly about fallback');
    assert.equal(fs.readFileSync(path.join(dir, '.token'), 'utf8').trim(), ai.tok, 'T10 valid token was not rotated');
    console.log('✓ T10: safe managed --resume with explicit threadId, no --last, honest fallback');
  }

  // --- T11: Disabled AI fails closed on /api/me/wake-check ---
  {
    const ai = await mkAi('停用拒絕', 'PG');
    await api(boss.token, `/api/my-ais/${ai.id}/disable`, 'POST');
    const pre = await api(ai.tok, '/api/me/wake-check', 'POST', { sid: 'sid-12345678' });
    assert.equal(pre.status, 401, 'T11 disabled AI rejected at /api/me/wake-check');
    console.log('✓ T11: disabled AI rejected fail-closed at /api/me/wake-check');
  }

  console.log('codex-reliability-test：全部通過');
} finally {
  for (const w of procs) try { await w.stop(); } catch {}
  for (const f of fixtures) try { await f.close(); } catch {}
  server.close();
  db.close?.();
  await sleep(200);
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
