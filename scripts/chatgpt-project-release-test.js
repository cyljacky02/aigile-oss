// Project identity on a ChatGPT connection, through the OAuth consent, the MCP
// endpoint and the owner's HTTP API. A project the connection may not name now
// (its project data unshared, the secretary paused, or lost by the connection)
// is refused exactly like an unknown one, whatever the call refers to it by;
// rule tools name a project only while its project data may be shared; and
// cross-project, improvement and anomaly views read only the projects the
// connection still serves, so a project it lost does not come back with the right.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-release-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const A = '預設專案', B = '第二專案';
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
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
  for (const id of [ownerId, devId]) await api(admin.token, `/api/participants/${id}/projects`, 'PUT', { projects: [A, B] });
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  const devCardB = await card(dev.token, B, 'Beta work', { status: '進行中' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  const delegate = (projects = [A, B]) => api(owner.token, secretary, 'PUT', { preset: 'Assistant', projects });
  await delegate();

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const connect = async () => {
    const res = await call(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId,
      query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 's',
        code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
    assert.equal(res.status, 200, res.text);
    const code = new URL(res.body.redirect).searchParams.get('code');
    return (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
      grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  };
  const rpc = (token, method, p) => call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p });
  const tool = async (token, name, args = {}) => (await rpc(token, 'tools/call', { name, arguments: args })).body;
  const data = out => out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  let token = await connect();

  // Fixtures in B, made while B is served: a plan, a rule run and a card.
  const asked = data(await tool(token, 'aigile_card_update', { project: B, cardId: devCardB.cardId, version: devCardB.version, requestId: 'u1',
    confirmed: true, title: 'Beta work, renamed' }));
  assert.equal(asked.error, 'APPROVAL_REQUIRED', JSON.stringify(asked));
  const rules = `${secretary}/rules`;
  const watch = project => ({ project, name: 'Watch ' + project, trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked',
    notify: ['agent'], timeoutMinutes: 60, timezone: 'Asia/Taipei' });
  for (const project of [A, B]) {
    const preview = await api(owner.token, rules + '/preview', 'POST', watch(project));
    await api(owner.token, rules, 'POST', { ...watch(project), previewId: preview.previewId });
  }
  await card(dev.token, A, 'Blocked in A', { status: '受阻', blocker: 'Vendor' });
  await card(dev.token, B, 'Blocked in B', { status: '受阻', blocker: 'Vendor' });
  await app.runRules({ now: Date.now() + 60_000 });
  const runs = data(await tool(token, 'aigile_rule_runs')).items;
  const runA = runs.find(r => r.project === A)?.runId, runB = runs.find(r => r.project === B)?.runId;
  assert.ok(runA && runB, 'a waiting run in each project: ' + JSON.stringify(runs));

  // Each pair refers to B in one call and to nothing that exists in the other.
  const pairs = () => [
    ['aigile_project_summary', { project: B }, { project: 'nope' }],
    ['aigile_card_context', { project: B }, { project: 'nope' }],
    ['aigile_card_context', { cardId: devCardB.cardId }, { cardId: 'ZZZQ-99999' }],
    ['aigile_card_create', { project: B, boardVersion: 0, requestId: 'c1', confirmed: true, title: 'x' },
      { project: 'nope', boardVersion: 0, requestId: 'c1', confirmed: true, title: 'x' }],
    ['aigile_rules', { project: B }, { project: 'nope' }],
    ['aigile_rule_run_complete', { runId: runB, outcome: 'done' }, { runId: 'rrun_nope', outcome: 'done' }],
    ['aigile_resume_approval', { id: asked.approval.id, version: asked.approval.version }, { id: 'apr_nope', version: asked.approval.version }],
    ['aigile_cross_project_share_preview', { projects: [B], targetProject: A }, { projects: ['nope'], targetProject: A }],
  ];
  const indistinguishable = async why => {
    for (const [name, hidden, unknown] of pairs()) {
      const a = await rpc(token, 'tools/call', { name, arguments: hidden });
      const b = await rpc(token, 'tools/call', { name, arguments: unknown });
      assert.equal(a.status, b.status, `${why}: ${name} status`);
      assert.equal(a.text, b.text, `${why}: ${name} tells a hidden project from an unknown one`);
      for (const s of [B, devCardB.cardId, 'Beta work', runB]) assert.ok(!a.text.includes(s), `${why}: ${name} returned ${s}`);
    }
  };

  // ===== Refusals cannot tell a hidden project from an unknown one =====
  const policy = await api(admin.token, '/api/workspace/external-sharing');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, projects: [A] });
  await indistinguishable('B unshared');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  await api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  await indistinguishable('paused');
  await api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  const personal = `/api/my-ais/${agentId}/external-sharing`;
  const ownCategories = (await api(owner.token, personal)).categories;
  await api(owner.token, personal, 'PUT', { categories: ownCategories.filter(c => c !== 'projects') });
  await indistinguishable('project data unshared');
  console.log('Refusals: unshared, paused or unnamed projects are refused exactly like unknown ones, by project, card, plan or run');

  // ===== Rule tools name no project whose project data is not shared =====
  for (const [name, args] of [['aigile_rule_runs', {}], ['aigile_rules', {}], ['aigile_rule_preview', watch(A)]]) {
    const text = (await rpc(token, 'tools/call', { name, arguments: args })).text;
    for (const s of [A, B, runA, runB, 'Watch']) assert.ok(!text.includes(s), `${name} names ${s} while project data is unshared: ${text}`);
  }
  await api(owner.token, personal, 'PUT', { categories: ownCategories });
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, categories: policy.categories.filter(c => c !== 'projects') });
  const workspaceOff = (await rpc(token, 'tools/call', { name: 'aigile_rule_runs', arguments: {} })).text;
  for (const s of [A, B, runA, runB]) assert.ok(!workspaceOff.includes(s), `aigile_rule_runs names ${s}: ${workspaceOff}`);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  assert.deepEqual(data(await tool(token, 'aigile_rule_runs')).items.map(r => r.project).sort(), [A, B].sort());
  console.log('Rules: rule metadata and runs leave only for projects whose project data is shared');

  // ===== A project the connection lost stays out of every aggregate after the right returns =====
  const projectsOf = out => (out.projects ?? []).map(p => p.project ?? p).sort();
  assert.deepEqual(projectsOf(data(await tool(token, 'aigile_cross_project_summary'))), [A, B].sort(), 'both before the loss');
  await delegate([A]);
  await delegate([A, B]);
  const summary = data(await tool(token, 'aigile_cross_project_summary'));
  assert.deepEqual(projectsOf(summary), [A], 'cross-project summary: ' + JSON.stringify(summary).slice(0, 300));
  const improvements = data(await tool(token, 'aigile_improvement_suggestions'));
  assert.ok(!improvements.error, JSON.stringify(improvements));
  assert.ok(!JSON.stringify(improvements).includes(B), 'improvement suggestions: ' + JSON.stringify(improvements).slice(0, 300));
  const anomalies = data(await tool(token, 'aigile_anomalies'));
  assert.ok(!anomalies.error, JSON.stringify(anomalies));
  assert.deepEqual(projectsOf(anomalies), [A]);
  assert.ok(!JSON.stringify(anomalies).includes(B));
  const runsAfter = data(await tool(token, 'aigile_rule_runs')).items;
  assert.deepEqual(runsAfter.map(r => r.project), [A]);
  await indistinguishable('B lost');
  // A new consent serves it again.
  token = await connect();
  assert.deepEqual(projectsOf(data(await tool(token, 'aigile_cross_project_summary'))), [A, B].sort());
  assert.deepEqual(projectsOf(data(await tool(token, 'aigile_anomalies'))), [A, B].sort());
  console.log('Loss: cross-project, improvement, anomaly and rule views leave out a lost project until the owner consents again');

  // ===== A stored plan is shown only while every project whose data it carries is visible =====
  // Cross-project publication plans hold text Aigile rendered from each source project.
  const share = async (projects, targetProject) => {
    const preview = data(await tool(token, 'aigile_cross_project_share_preview', { projects, targetProject }));
    assert.equal(preview.publishable, true, JSON.stringify(preview).slice(0, 400));
    assert.ok(preview.text.includes('Blocked in B'), 'the plan carries B\'s rendered data');
    const out = data(await tool(token, 'aigile_cross_project_share_publish', { projects, targetProject, previewId: preview.previewId }));
    assert.ok(out.approval?.id, JSON.stringify(out).slice(0, 400));
    return out.approval;
  };
  const decide = (plan, decision = 'approve') => api(owner.token, `/api/secretary/approvals/${plan.id}`, 'POST', { decision, version: plan.version });
  const resumePlan = plan => tool(token, 'aigile_resume_approval', { id: plan.id, version: plan.version });
  const pending = await share([A, B], A);
  const completed = await share([B, A], B);
  await decide(completed);
  assert.equal(data(await resumePlan(completed)).state, 'completed');
  const invalidated = await share([B], A);
  await decide(invalidated);
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, readOnlyIn: [A] }] });
  assert.equal(data(await resumePlan(invalidated)).state, 'invalidated');
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, readOnlyIn: [] }] });
  // A single-project plan in B, completed.
  const ctxDone = data(await tool(token, 'aigile_card_context', { cardId: devCardB.cardId }));
  const renamed = data(await tool(token, 'aigile_card_update', { project: B, cardId: devCardB.cardId, version: ctxDone.version ?? devCardB.version + 1,
    requestId: 'u2', confirmed: true, title: 'Beta work, renamed again' }));
  assert.equal(renamed.error, 'APPROVAL_REQUIRED', JSON.stringify(renamed));
  await decide(renamed.approval);
  assert.equal(data(await resumePlan(renamed.approval)).state, 'completed');
  const plans = { pending, completed, invalidated, single: renamed.approval };
  const unknownPlan = async plan => (await rpc(token, 'tools/call', { name: 'aigile_resume_approval', arguments: { id: 'apr_nope', version: plan.version } })).text;
  const unknownPanel = async () => (await rpc(token, 'tools/call', { name: 'aigile_project_panel', arguments: { approval: { id: 'apr_nope', version: 1 } } })).text;
  const plansHidden = async why => {
    for (const [state, plan] of Object.entries(plans)) {
      const shown = (await rpc(token, 'tools/call', { name: 'aigile_resume_approval', arguments: { id: plan.id, version: plan.version } })).text;
      assert.equal(shown, await unknownPlan(plan), `${why}: the ${state} plan answers like an unknown one`);
      for (const s of [B, 'Blocked in B', 'Beta work', 'Waiting', devCardB.cardId]) assert.ok(!shown.includes(s), `${why}: the ${state} plan released ${s}`);
      const panel = (await rpc(token, 'tools/call', { name: 'aigile_project_panel', arguments: { approval: { id: plan.id, version: plan.version } } })).text;
      assert.equal(panel, await unknownPanel(), `${why}: the panel shows the ${state} plan`);
    }
  };
  // Every plan is readable while both projects are visible.
  for (const plan of Object.values(plans)) assert.ok(!(await resumePlan(plan)).error);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', { ...policy, projects: [A] });
  await plansHidden('source unshared');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  await api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  await plansHidden('paused');
  await api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  await delegate([A]);
  await delegate([A, B]);
  await plansHidden('source lost');
  console.log('Plans: pending, completed and invalidated plans carrying a source project are withheld once that source is unshared, paused or lost');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
