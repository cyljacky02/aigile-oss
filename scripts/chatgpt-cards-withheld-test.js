// Cards withheld from ChatGPT while projects and messages are shared, through the
// ChatGPT MCP endpoint: every list or count that depends on cards is unknown
// (null) with a gap, never an empty "nothing to do"; and card titles and card
// text never leave inside message text either. Platform card notices and card
// quotes carry a generic marker instead, card numbers stay, and a member's own
// words stay as written. Once cards are shared again, messages read as before,
// and a reply carrying card text in a message is released only while cards are.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-cards-withheld-'));
const raw = await openTestDb(path.join(dir, 'switch.db'));
// A hook runs before chosen queries, so a sharing change can land in the middle of a call.
let hook = null;
const db = new Proxy(raw, { get(target, key) {
  if (key === 'get' || key === 'all') return async (sql, ...args) => {
    if (hook) await hook(sql);
    return target[key](sql, ...args);
  };
  const value = target[key];
  return typeof value === 'function' ? value.bind(target) : value;
} });
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const hook0 = { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/work', secret: 'whsec_' + randomBytes(32).toString('base64') };
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture', teamCacheMs: '0',
  eventFetch: async (destination, init) => {
    posts.push(init.body);
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, rawBody) => {
  const res = await call(token, p, method, body, rawBody);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
const WITHHELD = '[card withheld]';
const standard = ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents'];

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const ownerId = owner.participant.participantId, devId = dev.participant.participantId;
  for (const who of [owner, dev]) await api(admin.token, `/api/participants/${who.participant.participantId}/projects`, 'PUT', { projects: [A, B] });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Secretary', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B] });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  // No test card, like a real ChatGPT connection: one with a test card stops serving while cards are withheld.
  const consent = await api(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A,
    query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 'random',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const token = (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code: new URL(consent.redirect).searchParams.get('code'),
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  const rpc = async (method, p) => (await call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p })).body;
  const tool = async (name, args = {}) => {
    const reply = await rpc('tools/call', { name, arguments: args });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result.structuredContent ?? JSON.parse(reply.result.content[0].text);
  };
  const listed = async () => (await rpc('tools/list')).result.tools.map(t => t.name);
  // A monitor tool with nothing it may read is not offered at all; offered, it must not conclude "nothing found".
  const optional = async name => ((await listed()).includes(name) ? tool(name) : null);
  assert.ok((await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery: hook0 })).result.id);

  // Cards with canary titles and text, and the platform notices they produce in the group.
  const canary = {
    blockedTitle: 'CANARY-T1-payroll-ledger', blocker: 'CANARY-B1-vendor-keys', decisionTitle: 'CANARY-T2-merger-choice',
    lateTitle: 'CANARY-T3-late-block', lateBlocker: 'CANARY-B3-late-reason', next: 'CANARY-N1-next-step',
  };
  const blocked = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'blocked', title: canary.blockedTitle,
    status: '進行中', ownerId: devId, next: canary.next });
  const blockedNow = await api(dev.token, `/api/cards/${blocked.cardId}`);
  await api(dev.token, `/api/cards/${blocked.cardId}`, 'PATCH', { status: '受阻', blocker: canary.blocker, waitForId: ownerId, version: blockedNow.version });
  const decision = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'decision', title: canary.decisionTitle,
    type: '決策', deciderId: ownerId, status: '待確認' });
  await api(dev.token, '/api/messages', 'POST', { project: A, cardId: blocked.cardId, requestId: 'free', text: 'Vendor still silent, chasing today' });
  await api(dev.token, '/api/messages', 'POST', { project: A, requestId: 'quote', text: `Please read ${blocked.cardId}「${canary.blockedTitle}」 before Friday` });
  // A rule digest for the history the secretary reads back.
  const rule = { project: A, name: 'Digest', trigger: { type: 'schedule', days: 'daily', time: '09:00' }, timezone: 'UTC', action: 'summary', notify: ['agent'] };
  const preview = await api(owner.token, `${secretary}/rules/preview`, 'POST', rule);
  const saved = await api(owner.token, `${secretary}/rules`, 'POST', { ...rule, previewId: preview.previewId });
  await app.runRules({ now: Date.parse(saved.nextRuns[0].at) + 60_000 });
  await app.flushBackground();

  // The group really carries the canaries, so their absence below is the filter's doing.
  const group = (await api(owner.token, `/api/messages?project=${encodeURIComponent(A)}&limit=100`)).items ?? [];
  const groupText = JSON.stringify(group);
  for (const s of [canary.blockedTitle, canary.blocker, canary.decisionTitle]) assert.ok(groupText.includes(s), `the group carries ${s}`);
  assert.ok(group.some(m => m.text.startsWith('[通知]') && m.text.includes(canary.blockedTitle)), 'a platform card notice names the title');

  // Cards off, projects, workflows and messages shared.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: ['projects', 'workflows', 'messages'] });
  const mark = posts.length;
  // A block while cards are withheld must not wake ChatGPT with its title or reason.
  const late = await api(dev.token, '/api/cards', 'POST', { project: A, requestId: 'late', title: canary.lateTitle, status: '受阻',
    blocker: canary.lateBlocker, waitForId: ownerId });
  await app.flushBackground();
  await app.runTracking?.();
  await app.flushBackground();

  const secrets = Object.values(canary);
  const leaks = value => secrets.filter(s => JSON.stringify(value).includes(s));
  const summary = await tool('aigile_project_summary');
  const panel = await tool('aigile_project_panel');
  const tracked = await tool('aigile_blocked_cards');
  const history = await tool('aigile_rule_runs');
  const cross = await tool('aigile_cross_project_summary');
  const anomalies = await optional('aigile_anomalies');
  const improvements = await optional('aigile_improvement_suggestions');
  const wakes = posts.slice(mark).map(p => JSON.parse(p)).filter(p => p.type !== 'verification');
  for (const [where, value] of [['summary', summary], ['panel', panel], ['tracking', tracked], ['history', history], ['cross-project', cross],
    ['anomalies', anomalies], ['improvements', improvements], ['webhooks', wakes]]) {
    assert.deepEqual(leaks(value), [], `${where} leaks card content`);
  }
  console.log('Cards withheld: no card title, blocker or next step leaves in any reply, message or wake-up');

  // Messages keep card numbers and the member's own words; card content is replaced by one marker.
  for (const list of [summary.messages, panel.summary.messages]) {
    assert.ok(list.length >= 4, JSON.stringify(list));
    assert.ok(list.some(m => m.text === 'Vendor still silent, chasing today'), 'free text stays as written');
    const notices = list.filter(m => m.text.startsWith('[通知]'));
    assert.ok(notices.length >= 2, JSON.stringify(list));
    for (const n of notices) assert.match(n.text, /^\[通知\] (【[^】]*】)?[A-Z]{1,5}-\d+ \[card withheld\]$/, n.text);
    assert.ok(notices.some(n => n.text.includes(blocked.cardId)), 'a card notice keeps its card number');
    assert.ok(list.some(m => m.text === `Please read ${blocked.cardId}「${WITHHELD}」 before Friday`), 'a quoted card title is withheld');
    assert.ok(list.some(m => m.cardIds.includes(blocked.cardId)), 'card numbers linked to messages stay');
  }
  console.log('Cards withheld: notices and card quotes keep the card number and a marker; member free text stays');

  // Everything counted from cards is unknown, never an empty "nothing waiting".
  for (const s of [summary, panel.summary]) {
    assert.equal(s.complete, false);
    assert.ok(s.gaps.some(g => g.stream === 'cards' && g.reason === 'not_shared'));
    assert.equal(s.blockedCount, null);
    assert.equal(s.waitingOnOwner, null, 'waitingOnOwner is unknown, not an empty list');
  }
  const section = cross.projects?.find(p => p.project === A) ?? cross.sections?.find(p => p.project === A);
  assert.ok(section, JSON.stringify(cross));
  assert.equal(section.complete, false);
  assert.equal(section.waitingOnOwner, null);
  assert.equal(section.blocked, null);
  assert.equal(section.cards, null);
  assert.deepEqual([section.counts.open, section.counts.blocked], [null, null]);
  if (anomalies) assert.notEqual(anomalies.conclusion, 'no_anomalies', JSON.stringify(anomalies));
  if (improvements) assert.notEqual(improvements.conclusion, 'no_findings', JSON.stringify(improvements));
  assert.notEqual(tracked.complete, true);
  assert.ok(tracked.gaps?.some(g => g.project === A && g.reason === 'cards_not_shared'), JSON.stringify(tracked));
  const run = history.items.find(i => i.project === A);
  assert.ok(run && run.digest === null && run.gap === 'not_shared', JSON.stringify(history));
  console.log('Cards withheld: waiting, blocked and open lists and counts are unknown with a gap in summary, panel, cross-project, anomalies, tracking and history');

  // Sharing cards again restores the card notices, quotes and the waiting list.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard });
  const open = await tool('aigile_project_summary');
  assert.ok(open.messages.some(m => m.text.startsWith('[通知]') && m.text.includes(canary.blockedTitle)));
  assert.ok(open.messages.some(m => m.text.includes(`「${canary.blockedTitle}」`)));
  assert.ok(!JSON.stringify(open).includes(WITHHELD));
  assert.ok(open.waitingOnOwner.includes(blocked.cardId) && open.waitingOnOwner.includes(decision.cardId) && open.waitingOnOwner.includes(late.cardId));
  const openCross = (await tool('aigile_cross_project_summary')).projects.find(p => p.project === A);
  assert.ok(Array.isArray(openCross.blocked) && openCross.blocked.length >= 1);
  // Workflows withheld: an approval step could wait on the owner, so the waiting list is unknown too.
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard.filter(c => c !== 'workflows') });
  const noFlows = await tool('aigile_project_summary');
  assert.ok(noFlows.gaps.some(g => g.stream === 'workflows' && g.reason === 'not_shared'));
  assert.equal(noFlows.waitingOnOwner, null);
  assert.equal(noFlows.blockedCount, 2);
  await api(owner.token, `/api/my-ais/${agentId}/external-sharing`, 'PUT', { categories: standard });
  console.log('Cards shared: notices, quotes and the waiting list return; without workflows the waiting list is unknown');

  // A message carrying card text is released only while cards are shared when it leaves.
  // (The summary also probes the cards stream, so this guards the whole reply path.)
  await api(dev.token, '/api/messages', 'POST', { project: B, requestId: 'bnotice', text: `[通知] ${blocked.cardId} ${canary.blockedTitle}：copied notice` });
  const finalCheck = /FROM chatgpt_grants WHERE access_hash = \? AND access_until > \?/;
  let count = 0;
  hook = async sql => { if (finalCheck.test(sql)) count++; };
  const before = await rpc('tools/call', { name: 'aigile_project_summary', arguments: { project: B } });
  hook = null;
  assert.ok(JSON.stringify(before).includes(canary.blockedTitle), 'the notice leaves while cards are shared');
  const setCategories = categories => raw.run('UPDATE workspaces SET external_sharing = ? WHERE id = ?',
    JSON.stringify({ enabled: true, services: ['chatgpt'], projects: 'all', categories }), 'default');
  let k = 0;
  hook = async sql => { if (finalCheck.test(sql) && ++k === count) await setCategories(standard.filter(c => c !== 'cards')); };
  const after = await rpc('tools/call', { name: 'aigile_project_summary', arguments: { project: B } });
  hook = null;
  assert.ok(!JSON.stringify(after).includes(canary.blockedTitle), 'cards turned off before sending withholds the reply');
  await setCategories(standard);
  console.log('Provenance: a message with card text records the cards category and is withheld when cards are turned off before sending');
  await app.flushBackground();
} finally {
  await raw.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
