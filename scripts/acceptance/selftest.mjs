#!/usr/bin/env node
// Offline self-test for the acceptance scripts (NOT a platform pass). Serves an in-process Aigile on
// a loopback HTTP port with a fake signed-webhook receiver standing in for ChatGPT, then runs
// seed-live.mjs and collect-evidence.mjs against it as separate processes over HTTP:
//   - seeding works on a fresh station and is idempotent (second run prints the same fixture);
//   - the leak probe finds no canary and its positive controls hold;
//   - two surfaces (Work, dot UA) subscribe; the member's `block` command wakes both; Work only reads,
//     the dot claims and completes; a second block fails delivery to the dot; the ledger reports one
//     row per eligible event and surface, including the undelivered one, and nothing secret.
// Usage: node scripts/acceptance/selftest.mjs   (SELFTEST_KEEP=1 keeps the temp station, state and evidence)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../src/core.js';
import { dbStorage } from '../../src/storage-db.js';
import { dirStorage } from '../../src/storage-dir.js';
import { openTestDb } from '../test-db.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-acceptance-selftest-'));
const dbFile = path.join(dir, 'switch.db');
const db = await openTestDb(dbFile);
const issuer = 'https://aigile.example';
const posts = [];
const status = {};
const config = {
  openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    posts.push({ destination, ...init });
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {}, { status: status[destination] ?? 200 });
  },
};
const app = createApp({ db, storage: dbStorage(db), docStorage: dirStorage(path.join(dir, 'docs')), docText: '', config });
const settle = async () => { await app.flushBackground(); await app.flushBackground(); };
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await app(new Request(base + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), base);
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const stateFile = path.join(dir, 'state.json');
const adminPassword = 'Selftest-Admin-Pass-1';
const scriptEnv = { ...process.env, AIGILE_BASE_URL: base, AIGILE_ADMIN_USER: 'selftest-admin', AIGILE_ADMIN_PASSWORD: adminPassword, AIGILE_SEED_STATE: stateFile };
const script = async (name, args = []) => JSON.parse((await run(process.execPath, [path.join(here, name), ...args], { env: scriptEnv, maxBuffer: 64 << 20 })).stdout);
const call = async (token, p, method = 'GET', body, headers = {}) => {
  const response = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
    body: body === undefined ? undefined : body instanceof URLSearchParams ? body.toString() : JSON.stringify(body) });
  const text = await response.text();
  assert.ok(response.status < 300, `${method} ${p}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

try {
  // A station whose first member is the administrator with a password, as on a configured site.
  const admin = await call(null, '/api/join', 'POST', { name: 'SelftestAdmin', role: 'PG' });
  await call(admin.token, '/api/me/password', 'PUT', { username: 'selftest-admin', newPassword: adminPassword, newPasswordAgain: adminPassword });

  const first = await script('seed-live.mjs');
  const again = await script('seed-live.mjs');
  assert.deepEqual(again, first, 'seeding twice yields the same fixture');
  assert.equal(first.checks.visibleCardsInJ, 205);
  assert.equal(first.checks.uniqueVisibleIdsInJ, 205);
  assert.ok(first.checks.defaultOffNotShared && first.checks.hiddenProjectNotDelegable);
  assert.equal(first.privateData.otherAiMemorySet, true);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600, 'state file is private');
  console.log('selftest: seed is idempotent; 205 visible cards; private categories off; hidden project not delegable');

  const probe = await script('seed-live.mjs', ['probe']);
  assert.equal(probe.pass, true, JSON.stringify(probe));
  assert.equal(probe.controls.summaryVisibleIdsSeen, 205);
  assert.deepEqual(probe.controls.summaryUnexpectedIds, []);
  assert.equal(probe.controls.summaryBlockedCountOne, true);
  console.log('selftest: leak probe finds no canary; summary returns all 205 ids once, the human record is absent');

  // The owner connects the secretary as ChatGPT would (consent in Aigile, PKCE code exchange).
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const owner = (await call(null, '/api/auth/password', 'POST', state.people.owner)).token;
  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + '/api/chatgpt/mcp', redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const consent = await call(owner, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: first.agents.secretary, project: first.projects.J.id,
    cardId: first.cards.J.visibleCardIds[1], query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code',
      state: 'x', code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const code = new URL(consent.redirect).searchParams.get('code');
  const access = (await call(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code, grant_type: 'authorization_code',
    code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), { 'content-type': 'application/x-www-form-urlencoded' })).access_token;
  let id = 0;
  const rpc = (method, p, ua) => call(access, '/api/chatgpt/mcp', 'POST', { jsonrpc: '2.0', id: ++id, method, params: p }, { 'user-agent': ua });
  const WORK = 'openai-mcp/1.0.0 (Codex)', DOT = 'openai-mcp/1.0.0';
  const hook = name => ({ mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/' + name, secret: 'whsec_' + Buffer.alloc(32, name.length).toString('base64') });
  const work = hook('work'), dot = hook('dotdot');
  const from = new Date(Date.now() - 1000).toISOString();
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: work }, WORK)).result.id);
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: dot }, DOT)).result.id);

  const wakes = mark => posts.slice(mark).map(p => ({ to: p.destination, body: JSON.parse(p.body) })).filter(p => p.body.type !== 'verification');
  let mark = posts.length;
  const blocked = await script('seed-live.mjs', ['block', 'selftest-1']);
  await settle();
  const woke = wakes(mark);
  assert.deepEqual(woke.map(w => w.to).sort(), [dot.url, work.url].sort(), 'the member\'s block wakes both surfaces');
  const eventOf = url => woke.find(w => w.to === url).body.eventId;
  const tool = async (name, args, ua) => (await rpc('tools/call', { name, arguments: args }, ua)).result.structuredContent;
  const workRead = await tool('aigile_blocked_cards', { eventId: eventOf(work.url) }, WORK);
  const alert = workRead.blocked.find(b => b.cardId === blocked.cardId);
  assert.ok(alert, 'Work reads the new block back');
  await tool('aigile_blocked_cards', { eventId: eventOf(dot.url) }, DOT);
  const claim = await tool('aigile_blocked_card_update', { alertId: alert.alertId, state: 'in_progress', taskVersion: 0, eventId: eventOf(dot.url) }, DOT);
  await tool('aigile_blocked_card_update', { alertId: alert.alertId, state: 'completed', taskVersion: claim.task.version, note: 'private chat text', eventId: eventOf(dot.url) }, DOT);

  status[dot.url] = 500; // the dot's callback fails for the second block: an undelivered eligible event
  await script('seed-live.mjs', ['block', 'selftest-2']);
  await settle();

  const evidenceDir = path.join(dir, 'evidence');
  const summary = await script('collect-evidence.mjs', ['--from', from, '--label', 'selftest', '--out', evidenceDir, '--db', dbFile]);
  const report = JSON.parse(fs.readFileSync(path.join(evidenceDir, 'evidence.json'), 'utf8'));
  assert.equal(report.ledger.denominator, 2, 'both blocks are eligible events');
  assert.equal(report.ledger.rows.length, 4, 'one row per event and surface');
  assert.deepEqual(summary.perSurface.work, { events: 2, delivered: 2, readBack: 1, completed: 1, recovered: 0, open: 1, otherResults: 0 });
  assert.deepEqual(summary.perSurface.dot, { events: 2, delivered: 1, readBack: 1, completed: 1, recovered: 0, open: 1, otherResults: 0 });
  const undelivered = report.ledger.rows.find(r => r.surface === 'dot' && !r.deliveredAt);
  assert.ok(undelivered && undelivered.result === 'open' && undelivered.agentStart === 'unknown', 'the undelivered event stays in the denominator');
  assert.deepEqual(Object.values(summary.exactlyOnce), [0, 0, 0, 0]);
  const text = fs.readFileSync(path.join(evidenceDir, 'evidence.json'), 'utf8') + fs.readFileSync(path.join(evidenceDir, 'evidence.md'), 'utf8');
  assert.ok(!text.includes('private chat text'), 'task notes are redacted');
  assert.ok(!/whsec_|dv_[\w-]{20}|Bearer /.test(text), 'no secrets');
  for (const p of Object.values(state.people)) assert.ok(!text.includes(p.password));
  console.log('selftest: ledger counts every eligible event per surface (incl. undelivered), redacts notes and secrets');

  status[dot.url] = 200;
  const paused = await script('seed-live.mjs', ['block', 'selftest-3', '--kind', 'work', '--pause-after-delivery']);
  assert.equal(paused.paused, true);
  assert.equal(paused.deliveredAt.length, 2, 'both active subscriptions accepted the callback before the pause');
  await script('seed-live.mjs', ['resume']);
  await script('seed-live.mjs', ['legacy']);
  assert.equal((await script('seed-live.mjs', ['legacy-check'])).pass, true);
  console.log('selftest: block --pause-after-delivery pauses after both callbacks; legacy / legacy-check work on one build');

  // Live-run helpers: refusals, standing grants, pause/resume, sharing toggle, member replies, workspace policy.
  const refusals = await script('seed-live.mjs', ['refusals']);
  assert.equal(refusals.pass, true, JSON.stringify(refusals.results.filter(r => !r.refused)));
  const grant = await script('seed-live.mjs', ['grant', 'J', 'Bug']);
  assert.equal(grant.status, 'active');
  await script('seed-live.mjs', ['revoke-grant', grant.grantId]);
  assert.equal((await script('seed-live.mjs', ['pause'])).paused, true);
  assert.equal((await script('seed-live.mjs', ['resume'])).paused, false);
  assert.ok(!(await script('seed-live.mjs', ['sharing', 'cards-off'])).categories.includes('cards'));
  assert.ok((await script('seed-live.mjs', ['sharing', 'restore'])).categories.includes('cards'));
  const accepted = await script('seed-live.mjs', ['accept', first.cards.J.visibleCardIds[3]]);
  assert.ok(accepted.messageId);
  assert.ok((await script('seed-live.mjs', ['reply', first.cards.D.contradictionCard])).messageId);
  assert.equal((await script('seed-live.mjs', ['policy', 'off'])).enabled, false);
  assert.equal((await script('seed-live.mjs', ['policy', 'on'])).enabled, true);
  const roles = await script('seed-live.mjs', ['role', 'D', 'viewer']);
  assert.deepEqual([roles.previousRole, roles.role], ['member', 'viewer']);
  await script('seed-live.mjs', ['role', 'D', 'member']);
  console.log('selftest: refusals all refused; grant, pause, sharing, policy, role and member helpers work');

  console.log('selftest: all passed');
} finally {
  server.close();
  await db.close();
  if (process.env.SELFTEST_KEEP) console.log('selftest: kept', dir);
  else fs.rmSync(dir, { recursive: true, force: true });
}
