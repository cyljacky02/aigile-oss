// Acceptance test for T14: read-only local Doctor / status tool (public/aigile-doctor.mjs).
// Verifies accurate checkpoint diagnostics, dual-agent same-CWD inspection, strict secret redaction,
// zero model calls, and zero local state mutations.
// Usage: node scripts/codex-doctor-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.ts';
import { createLiveHub } from '../src/messages/live.ts';
import { dbStorage } from '../src/storage-db.ts';
import { openTestDb } from './test-db.js';
import { scriptHashes } from './script-hashes.mjs';
import { testToken } from './test-token.js';
import { startCodexAppServerFixture } from './codex-app-server-fixture.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const DOCTOR = path.join(ROOT, 'public', 'aigile-doctor.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-doctor-test-'));
const db = await openTestDb(path.join(tmp, 'switch.db'));
const live = createLiveHub();
const app = createApp({
  db,
  live,
  storage: dbStorage(db),
  docText: '',
  scriptHashes: scriptHashes(),
  config: { openJoin: '1', rateLimitPerMin: '100000', teamCacheMs: '0' },
});

const server = http.createServer(async (req, res) => {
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

const runDoctor = (extraArgs, cwd, extraEnv = {}) => new Promise(resolve => {
  execFile(process.execPath, [DOCTOR, ...extraArgs], {
    cwd,
    timeout: 15_000,
    env: { ...process.env, AIGILE_AGENT: '', AIGILE_TOKEN: '', ...extraEnv },
  }, (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
});

const fixtures = [];
try {
  const boss = (await api(null, '/api/join', 'POST', { name: '診斷老闆', role: 'PO' })).body;
  const mkAi = async (name, roleKey) => {
    const a = (await api(boss.token, '/api/my-ais', 'POST', {
      projects: ['預設專案'], roleKey, role: roleKey, name,
      duties: 'd', style: 's', autonomy: 'a', mustConfirm: 'm', handoff: 'h',
    })).body;
    const tok = await testToken(db, a.participantId);
    const ag = (await api(tok, '/api/me/watcher-env')).body.agent;
    return { id: a.participantId, tok, agent: ag };
  };
  const aiA = await mkAi('診斷甲', 'PG');
  const aiB = await mkAi('診斷乙', 'QA');
  const secretMessageBody = 'SUPER_SECRET_MESSAGE_BODY_99118822';
  const fakeSbKey = 'sb_secret_anon_key_do_not_leak_998877';
  await api(boss.token, '/api/messages', 'POST', {
    project: '預設專案', requestId: 'doc_m1', recipientIds: [aiA.id], replyFrom: [aiA.id], text: secretMessageBody,
  });

  const wd = fs.mkdtempSync(path.join(tmp, 'wd-'));
  const codexHome = fs.mkdtempSync(path.join(tmp, 'cxh-'));
  const aigileHome = fs.mkdtempSync(path.join(tmp, 'ah-'));
  fs.mkdirSync(path.join(aigileHome, '.aigile'), { recursive: true });
  const mcpScript = path.join(aigileHome, '.aigile', 'aigile-mcp.mjs');
  fs.writeFileSync(mcpScript, '// mcp stub\n');
  fs.writeFileSync(path.join(codexHome, 'config.toml'),
    `sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = true\n[mcp_servers.aigile]\ncommand = "node"\nargs = ["${mcpScript.replace(/\\/g, '/')}"]\nenv_vars = ["AIGILE_AGENT"]\n`);

  const dirA = path.join(wd, '.aigile', aiA.agent);
  const dirB = path.join(wd, '.aigile', aiB.agent);
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.writeFileSync(path.join(dirA, '.token'), aiA.tok);
  fs.writeFileSync(path.join(dirA, 'watcher.env'), `AIGILE_BASE=${BASE}\nAIGILE_ME=${aiA.id}\nSUPABASE_URL=https://demo.supabase.co\nSUPABASE_KEY=${fakeSbKey}\nWAKE_CMD=node .aigile/watcher/aigile-codex.mjs --agent ${aiA.agent}\n`);
  fs.writeFileSync(path.join(dirA, 'watcher.pid'), String(process.pid));
  fs.writeFileSync(path.join(dirA, 'bell.json'), JSON.stringify({ v: 1, seq: 1, pending: 1, heartbeatAt: new Date().toISOString(), wakes: [] }));

  // Agent B: closed window & invalid token
  fs.writeFileSync(path.join(dirB, '.token'), 'bad_token_for_agent_b_1234567890');
  fs.writeFileSync(path.join(dirB, 'watcher.env'), `AIGILE_BASE=${BASE}\nAIGILE_ME=${aiB.id}\nWAKE_CMD=node .aigile/watcher/aigile-codex.mjs --agent ${aiB.agent}\n`);
  fs.writeFileSync(path.join(dirB, 'watcher.pid'), String(process.pid));

  const fixA = await startCodexAppServerFixture({ agentDir: dirA });
  fixtures.push(fixA);
  fixA.publishForeground();

  // Snapshot directory file list before running doctor (verify strictly read-only)
  const beforeFiles = fs.readdirSync(dirA).sort();
  const r = await runDoctor(['--json', '--probe-live'], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const afterFiles = fs.readdirSync(dirA).sort();
  assert.deepEqual(afterFiles, beforeFiles, 'T14 doctor does not create/modify files in agent dir');

  // Strict redaction check across raw stdout
  for (const secret of [aiA.tok, fixA.key, fakeSbKey, secretMessageBody, 'bad_token_for_agent_b_1234567890']) {
    assert.ok(!r.stdout.includes(secret), `T14 doctor output leaked secret: ${secret.slice(0, 8)}...`);
  }

  const report = JSON.parse(r.stdout);
  assert.equal(report.redacted, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.modelCalled, false);
  assert.equal(report.environment.sameCwdMultiAgent, true);
  assert.equal(report.agents.length, 2);

  const repA = report.agents.find(x => x.agent === aiA.agent);
  assert.equal(repA.dimensions.auth, 'ok');
  assert.equal(repA.dimensions.watcher, 'running');
  assert.equal(repA.dimensions.session, 'ready');
  assert.equal(repA.dimensions.mcp, 'ok');
  assert.equal(repA.dimensions.overallReady, true);
  assert.equal(repA.dimensions.readyToAccept, true);
  assert.equal(repA.dimensions.healthy, true);
  assert.equal(repA.dimensions.degraded, false);
  assert.equal(repA.dimensions.identityMismatch, false);
  assert.equal(repA.server.liveProbe.ok, true);
  assert.equal(repA.backlog.pendingCount, 1);
  assert.equal(repA.backlog.wakeCount, 1);

  const repB = report.agents.find(x => x.agent === aiB.agent);
  assert.equal(repB.dimensions.auth, 'invalid');
  assert.equal(repB.dimensions.session, 'closed');
  assert.equal(repB.dimensions.overallReady, false);
  assert.equal(repB.dimensions.readyToAccept, false);
  assert.equal(repB.dimensions.healthy, false);
  assert.equal(repB.dimensions.degraded, true);
  assert.ok(repB.hints.some(h => /401/.test(h)), 'T14 doctor provides actionable 401 hint');
  assert.ok(repB.hints.some(h => /視窗未開啟/.test(h)), 'T14 doctor provides actionable closed-window hint');

  // Without runtime-state.json and without --probe-live, transport is speculative 'expected_sse'
  //        and MUST NOT be reported as healthy or readyToAccept!
  const rSpec = await runDoctor(['--json', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  assert.equal(rSpec.code, 0, rSpec.stderr);
  const specRep = JSON.parse(rSpec.stdout).agents[0];
  assert.equal(specRep.dimensions.transport, 'expected_sse');
  assert.equal(specRep.dimensions.healthy, false, 'speculative expected_sse is NOT healthy');
  assert.equal(specRep.dimensions.readyToAccept, false, 'speculative expected_sse is NOT readyToAccept');
  assert.equal(specRep.dimensions.degraded, true);

  // Busy session (with proven connected transport) is healthy=true but readyToAccept=false / overallReady=false
  const rtPathA = path.join(dirA, 'runtime-state.json');
  fs.writeFileSync(rtPathA, JSON.stringify({ transport: { mode: 'sse', status: 'connected', lastError: null }, session: 'busy', quota: { capUntil: null }, retry: { consecutiveFailures: 0, circuitOpen: false, nextRetryAt: null }, unackedNeedsAttention: [], recentEvents: [] }));
  fixA.state.busy = true;
  const rBusy = await runDoctor(['--json', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  assert.equal(rBusy.code, 0, rBusy.stderr);
  const busyRep = JSON.parse(rBusy.stdout).agents[0];
  assert.equal(busyRep.dimensions.session, 'busy');
  assert.equal(busyRep.dimensions.healthy, true, 'busy session is healthy');
  assert.equal(busyRep.dimensions.readyToAccept, false, 'busy session is NOT readyToAccept');
  assert.equal(busyRep.dimensions.overallReady, false, 'busy session is NOT overallReady');
  assert.equal(busyRep.dimensions.busyStalled, false, 'busy with fresh work is not a stall');
  assert.equal(busyRep.quota.maxPerHour, 30, 'Codex foreground default: 30 wakes per hour');
  assert.equal(busyRep.quota.maxPerDay, 180, 'Codex foreground default: 180 wakes per 24h');
  // Busy while wake work has waited past --stall-after: flagged with an actionable hint (a turn stuck on reconnect/approval)
  await new Promise(r => setTimeout(r, 1100));
  const rStall = await runDoctor(['--json', '--agent', aiA.agent, '--stall-after', '1'], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  const stallRep = JSON.parse(rStall.stdout).agents[0];
  assert.equal(stallRep.dimensions.busyStalled, true, 'busy past --stall-after is flagged');
  assert.equal(stallRep.dimensions.degraded, true, 'a stalled busy session is degraded');
  assert.ok(stallRep.backlog.oldestWakeAgeSec >= 1);
  assert.ok(stallRep.hints.some(h => /前景回合一直忙碌/.test(h)), 'stall hint tells the human what to check');
  fixA.state.busy = false;

  // Degraded transport must NOT report readyToAccept / healthy
  fs.writeFileSync(rtPathA, JSON.stringify({ transport: { mode: 'sse', status: 'degraded', lastError: 'drop' }, session: 'idle', quota: { capUntil: null }, retry: { consecutiveFailures: 0, circuitOpen: false, nextRetryAt: null }, unackedNeedsAttention: [], recentEvents: [] }));
  const rDeg = await runDoctor(['--json', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  const degRep = JSON.parse(rDeg.stdout).agents[0];
  assert.equal(degRep.dimensions.transport, 'degraded');
  assert.equal(degRep.dimensions.healthy, false, 'degraded transport is not healthy');
  assert.equal(degRep.dimensions.readyToAccept, false, 'degraded transport is not readyToAccept');
  assert.equal(degRep.dimensions.degraded, true);
  fs.rmSync(rtPathA, { force: true });

  // Live E2E finding: when watcher is stopped, stale runtime-state.json MUST NOT report transport='connected'
  // and closed-session hint must not claim 'Watcher 仍在線'.
  const savedPidA = fs.readFileSync(path.join(dirA, 'watcher.pid'), 'utf8');
  fs.writeFileSync(path.join(dirA, 'watcher.pid'), '99999999');
  fs.writeFileSync(rtPathA, JSON.stringify({ transport: { mode: 'sse', status: 'connected', lastError: null }, session: 'idle', quota: { capUntil: null }, retry: { consecutiveFailures: 0, circuitOpen: false, nextRetryAt: null }, unackedNeedsAttention: [], recentEvents: [] }));
  fixA.unpublishForeground();
  const rStopped = await runDoctor(['--json', '--probe-live', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  assert.equal(rStopped.code, 0, rStopped.stderr);
  const stoppedRep = JSON.parse(rStopped.stdout).agents[0];
  assert.equal(stoppedRep.dimensions.watcher, 'stopped');
  assert.equal(stoppedRep.dimensions.transport, 'disconnected', 'stopped watcher must not report stale transport=connected');
  assert.equal(stoppedRep.transport.liveProbe?.ok, true, 'liveProbe still reports server SSE reachability separately');
  assert.ok(!stoppedRep.hints.some(h => /Watcher 仍在線/.test(h)), 'stopped watcher hint must not claim Watcher is still online');
  fs.writeFileSync(path.join(dirA, 'watcher.pid'), savedPidA);
  fs.rmSync(rtPathA, { force: true });
  fixA.publishForeground();

  // Identity mismatch (Agent B's valid token placed in Agent A's folder) fails readiness
  fs.writeFileSync(path.join(dirA, '.token'), aiB.tok);
  const rMis = await runDoctor(['--json', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  const misRep = JSON.parse(rMis.stdout).agents[0];
  assert.equal(misRep.identity.participantIdMatch, false);
  assert.equal(misRep.identity.agentCodeMatch, false);
  assert.equal(misRep.dimensions.identityMismatch, true, 'identityMismatch flagged');
  assert.equal(misRep.dimensions.healthy, false, 'identityMismatch is not healthy');
  assert.equal(misRep.dimensions.readyToAccept, false, 'identityMismatch is not readyToAccept');
  assert.equal(misRep.dimensions.overallReady, false);
  fs.writeFileSync(path.join(dirA, '.token'), aiA.tok);

  // Offline mode + human-readable summary
  const rOff = await runDoctor(['--offline'], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  assert.equal(rOff.code, 0, rOff.stderr);
  assert.match(rOff.stdout, /Aigile Doctor/);
  assert.ok(!rOff.stdout.includes(aiA.tok) && !rOff.stdout.includes(fixA.key));

  // Missing env_vars detection
  fs.writeFileSync(path.join(codexHome, 'config.toml'), `[mcp_servers.aigile]\ncommand = "node"\nargs = ["${mcpScript.replace(/\\/g, '/')}"]\n`);
  const rMcp = await runDoctor(['--offline', '--json', '--agent', aiA.agent], wd, { CODEX_HOME: codexHome, AIGILE_HOME: aigileHome });
  const mcpReport = JSON.parse(rMcp.stdout);
  assert.equal(mcpReport.mcp.status, 'missing_env_vars');
  assert.equal(mcpReport.agents[0].dimensions.overallReady, false);

  console.log('codex-doctor-test：全部通過');
} finally {
  for (const f of fixtures) try { await f.close(); } catch {}
  server.close();
  db.close?.();
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}
