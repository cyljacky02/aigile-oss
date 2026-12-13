// One ChatGPT connection serves every project in the secretary's delegation.
// Through the OAuth consent, the MCP endpoint and the owner's HTTP API: one
// consent without a card number serves two delegated projects (summary, rules,
// rule wake-ups and card writes in the second); each project is still gated by
// its own delegation and sharing; narrowing or losing one project stops only it;
// a grant made for one project with a test card keeps working.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-multi-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const hook = 'https://connectors.api.openai.com/hooks/dot';
const delivery = { mode: 'webhook', url: hook, secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') };
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    posts.push(JSON.parse(init.body));
    const body = JSON.parse(init.body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const devId = dev.participant.participantId;
  const membership = (id, projects) => api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects });
  await membership(ownerId, [A, B]);
  await membership(devId, [A, B]);
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const cardA = await card(owner.token, A, 'Alpha work', { status: '進行中' });
  const cardB = await card(dev.token, B, 'Beta work', { status: '進行中' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const consent = fields => call(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, ...fields,
    query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 's',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  const connect = async fields => {
    const res = await consent(fields);
    assert.equal(res.status, 200, res.text);
    const code = new URL(res.body.redirect).searchParams.get('code');
    return (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
      grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  };
  const rpc = async (token, method, p) => (await call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p }));
  const tool = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).body;
  const data = out => out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  const mine = async () => (await api(owner.token, '/api/my-ais')).items.find(i => i.participantId === agentId).external;

  // Consent asks for no card number. The connection serves both delegated projects.
  let token = await connect({});
  assert.deepEqual((await mine()).projects, [A, B]);
  assert.equal((await mine()).connection, 'connected');
  assert.equal((await mine()).cardId, undefined);
  const tools = (await rpc(token, 'tools/list')).body.result.tools;
  const names = tools.map(t => t.name);
  for (const hidden of ['aigile_test_card', 'aigile_test_pending']) assert.ok(!names.includes(hidden), hidden);
  assert.ok(!(await rpc(token, 'events/list')).body.result.events.some(e => e.name === 'aigile.test'));
  assert.equal((await tool(token, 'aigile_test_card')).error.code, -32602);
  assert.equal((await rpc(token, 'events/subscribe', { name: 'aigile.test', arguments: { channel: 'dot' }, delivery })).body.error.code, -32602);
  assert.equal((await call(owner.token, `/api/chatgpt/test-events/${agentId}`, 'POST', { channel: 'dot' })).status, 404);
  const summaryTool = tools.find(t => t.name === 'aigile_project_summary');
  assert.deepEqual(summaryTool.inputSchema.properties.project.enum, [A, B]);
  assert.deepEqual(tools.find(t => t.name === 'aigile_card_create').inputSchema.properties.project.type, 'string');
  console.log('Consent: no card number; one connection serves both delegated projects; no test tools are listed');

  // The summary reads the default project, or the second one when asked.
  const summaryA = JSON.parse((await tool(token, 'aigile_project_summary')).result.content[0].text);
  assert.equal(summaryA.project, A);
  assert.deepEqual(summaryA.cards.map(c => c.cardId), [cardA.cardId]);
  const summaryB = JSON.parse((await tool(token, 'aigile_project_summary', { project: B })).result.content[0].text);
  assert.equal(summaryB.project, B);
  assert.deepEqual(summaryB.cards.map(c => c.cardId), [cardB.cardId]);
  assert.ok((await mine()).verifiedAt, 'a released summary verifies the lookup');
  assert.equal((await tool(token, 'aigile_project_summary', { project: 'nope' })).error.code, -32001);
  console.log('Summary: the default project and the second project, each with only its own cards');

  // Card writes in the second project through the same connection.
  const ctxB = data(await tool(token, 'aigile_card_context', { project: B }));
  assert.equal(ctxB.project, B);
  const madeB = data(await tool(token, 'aigile_card_create', { project: B, boardVersion: ctxB.boardVersion, requestId: 'mb1', confirmed: true, title: 'Made in B' }));
  assert.equal(madeB.project, B, JSON.stringify(madeB));
  assert.ok(madeB.cardId);
  // A card number names its own project.
  const shownB = data(await tool(token, 'aigile_card_context', { cardId: madeB.cardId }));
  assert.equal(shownB.cardId, madeB.cardId);
  // A change to another member's card in the second project waits for the owner and resumes by plan id.
  const asked = data(await tool(token, 'aigile_card_update', { project: B, cardId: cardB.cardId, version: cardB.version, requestId: 'ub1',
    confirmed: true, title: 'Beta work, renamed' }));
  assert.equal(asked.error, 'APPROVAL_REQUIRED', JSON.stringify(asked));
  assert.equal(asked.approval.project, B);
  assert.equal((await call(owner.token, `/api/secretary/approvals/${asked.approval.id}`, 'POST', { decision: 'approve', version: asked.approval.version })).status, 200);
  const resumed = data(await tool(token, 'aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version }));
  assert.equal(resumed.state, 'completed', JSON.stringify(resumed));
  assert.equal((await api(owner.token, '/api/cards/' + cardB.cardId)).title, 'Beta work, renamed');
  console.log('Cards: context, create and an approved change in the second project; card numbers and plans resolve their project');

  // A rule for the second project wakes the subscription and is completed by run id alone.
  const sub = (await rpc(token, 'events/subscribe', { name: 'aigile.blocked_cards', arguments: {}, delivery })).body.result;
  assert.ok(sub?.id);
  const watch = { project: B, name: 'Watch B', trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked', notify: ['agent'], timeoutMinutes: 30 };
  const preview = data(await tool(token, 'aigile_rule_preview', watch));
  assert.deepEqual([preview.rule.project, preview.allowed], [B, true]);
  const rule = data(await tool(token, 'aigile_rule_create', { ...watch, previewId: preview.previewId }));
  assert.equal(rule.status, 'active');
  const listed = data(await tool(token, 'aigile_rules', { project: B }));
  assert.deepEqual(listed.items.map(r => r.name), ['Watch B']);
  assert.deepEqual(data(await tool(token, 'aigile_rules')).items, []);
  const mark = posts.length;
  const later = Date.now() + 60_000;
  const blocked = await card(dev.token, B, 'Blocked in B', { status: '受阻', blocker: 'Waiting' });
  await app.runRules({ now: later });
  await app.flushBackground();
  const woke = posts.slice(mark).filter(p => p.name === 'aigile.blocked_cards');
  const runIds = woke.flatMap(p => p.data.ruleRuns.map(r => r.runId));
  assert.equal(runIds.length, 1, JSON.stringify(woke));
  assert.ok(woke.some(p => p.data.alerts.some(a => a.project === B && a.cardId === blocked.cardId)), 'tracking covers the second project');
  const runs = data(await tool(token, 'aigile_rule_runs'));
  assert.deepEqual(runs.items.map(r => [r.runId, r.project]), [[runIds[0], B]]);
  assert.deepEqual(data(await tool(token, 'aigile_rule_run_complete', { runId: runIds[0], outcome: 'done' })), { runId: runIds[0], state: 'completed' });
  console.log('Rules: a rule for the second project, its wake-up and its result through one connection');

  // Per project, the delegation still gates: Observer in B reads but cannot write there.
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B], overrides: { [B]: { preset: 'Observer' } } });
  const ctxA = data(await tool(token, 'aigile_card_context', { project: A }));
  const madeA = data(await tool(token, 'aigile_card_create', { project: A, boardVersion: ctxA.boardVersion, requestId: 'ma1', confirmed: true, title: 'Made in A' }));
  assert.equal(madeA.project, A, JSON.stringify(madeA));
  const refusedB = data(await tool(token, 'aigile_card_create', { project: B, boardVersion: ctxB.boardVersion, requestId: 'mb2', confirmed: true, title: 'Not in B' }));
  assert.equal(refusedB.error, 'ACCESS_DENIED', JSON.stringify(refusedB));
  assert.equal(JSON.parse((await tool(token, 'aigile_project_summary', { project: B })).result.content[0].text).project, B);
  // The owner's read-only role in B gates the same way.
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, readOnlyIn: [B] }] });
  assert.equal(data(await tool(token, 'aigile_card_create', { project: B, boardVersion: ctxB.boardVersion, requestId: 'mb3', confirmed: true, title: 'Still not in B' })).error, 'ACCESS_DENIED');
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, readOnlyIn: [] }] });
  // Sharing gates per project: B is not released, so it is not served at all.
  const policy = await api(admin.token, '/api/workspace/external-sharing');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, projects: [A] });
  assert.equal((await tool(token, 'aigile_project_summary', { project: B })).error.code, -32001);
  assert.deepEqual((await rpc(token, 'tools/list')).body.result.tools.find(t => t.name === 'aigile_project_summary').inputSchema.properties.project.enum, [A]);
  assert.ok(!JSON.stringify((await rpc(token, 'tools/list')).body).includes(B));
  assert.deepEqual((await mine()).projects, [A]);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  assert.equal(JSON.parse((await tool(token, 'aigile_project_summary', { project: B })).result.content[0].text).project, B);
  console.log('Gates: delegation preset, the owner\'s read-only role and sharing still apply per project');

  // Removing B from the delegation stops B; the connection keeps serving A.
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A] });
  assert.equal((await tool(token, 'aigile_project_summary', { project: B })).error.code, -32001);
  assert.equal(JSON.parse((await tool(token, 'aigile_project_summary')).result.content[0].text).project, A);
  assert.deepEqual((await mine()).projects, [A]);
  await card(dev.token, B, 'Blocked after removal', { status: '受阻' });
  await app.runRules({ now: later + 120_000 });
  assert.deepEqual((await api(owner.token, `${secretary}/tracking`)).subscriptions.find(s => s.id === sub.id).projects, [A]);
  assert.equal((await api(owner.token, `${secretary}/rules`)).items.find(r => r.name === 'Watch B').status, 'suspended');
  // A plan of a project the connection no longer serves is not shown or continued, whatever project the call names.
  for (const project of [undefined, A]) {
    const out = await tool(token, 'aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version, ...(project ? { project } : {}) });
    assert.equal(out.error?.code, -32001, JSON.stringify(out));
  }
  // Delegating B again does not revive it on this connection; a new consent does.
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });
  assert.equal((await tool(token, 'aigile_project_summary', { project: B })).error.code, -32001);
  assert.deepEqual((await mine()).projects, [A]);
  console.log('Narrowing: a removed project stops being served, tracked and ruled; the other keeps working');

  // Losing membership of the default project stops it; the connection moves on to the next.
  const again = await connect({});
  assert.deepEqual((await mine()).projects, [A, B]);
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'a new consent replaces the old connection');
  token = again;
  await membership(ownerId, [B]);
  assert.equal(JSON.parse((await tool(token, 'aigile_project_summary')).result.content[0].text).project, B);
  assert.equal((await tool(token, 'aigile_project_summary', { project: A })).error.code, -32001);
  assert.deepEqual((await mine()).projects, [B]);
  // Coming back to the project does not revive it on this connection; a new consent does.
  await membership(ownerId, [A, B]);
  assert.equal((await tool(token, 'aigile_project_summary', { project: A })).error.code, -32001);
  assert.deepEqual((await mine()).projects, [B]);
  // Revoking the whole delegation ends the connection.
  await api(owner.token, secretary + '/activity/revoke', 'POST', {});
  assert.equal((await rpc(token, 'tools/list')).status, 401);
  await membership(ownerId, [A, B]);
  await api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects: [A, B] });
  assert.equal((await rpc(token, 'tools/list')).status, 401, 'restored rights never revive a revoked connection');
  console.log('Loss: a lost default project falls back to the next one; a full revocation ends the connection');

  // A connection consented for one project with a test card keeps working and serves both.
  const ownCard = await card(owner.token, B, 'Owner test card');
  const legacy = await connect({ project: B, cardId: ownCard.cardId });
  assert.equal((await mine()).cardId, ownCard.cardId);
  assert.deepEqual((await mine()).projects, [B, A]);
  assert.equal(JSON.parse((await tool(legacy, 'aigile_project_summary')).result.content[0].text).project, B);
  assert.equal(JSON.parse((await tool(legacy, 'aigile_project_summary', { project: A })).result.content[0].text).project, A);
  assert.equal((await consent({ project: B, cardId: cardA.cardId })).status, 403, 'a test card must be in the chosen project');
  assert.equal((await consent({ project: 'nope' })).status, 403);
  console.log('Compatibility: a single-project grant with a test card keeps working');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
