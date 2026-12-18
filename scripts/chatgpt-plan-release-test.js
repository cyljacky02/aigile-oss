// Plans and replies on a ChatGPT connection are released against visibility as it is
// when they leave, through the OAuth consent, the MCP endpoint and the owner's API:
// a source project's sharing revoked while a resume runs withholds the reply, and a
// wake-up assembled before such a revocation is not sent with that project in it.
// A project a plan created (project.create) or built (project.build) is part of the
// plan's scope: while it is not visible the plan answers exactly like an unknown
// one, and its id never leaves, whether it was kept out of the delegation or lost.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-plan-release-'));
const raw = await openTestDb(path.join(dir, 'switch.db'));
// A hook runs before chosen queries, so a revocation can land in the middle of a call.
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
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '100000', appUrl: issuer, masterKey: 'local fixture', teamCacheMs: '0',
  eventFetch: async (destination, init) => {
    const body = JSON.parse(init.body);
    posts.push(body);
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, rawBody) => {
  const res = await call(token, p, method, body, rawBody);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  for (const p of [admin, owner, dev]) await api(admin.token, `/api/participants/${p.participant.participantId}/projects`, 'PUT', { projects: [A, B] });
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title, ...fields });
  await card(dev.token, B, 'Blocked in B', { status: '受阻', blocker: 'Waiting on B vendor' });
  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [A, B] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B] });
  await api(admin.token, '/api/workspace/settings', 'PUT', { createProjects: 'members' });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const connect = async () => {
    const res = await call(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: A,
      query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 's',
        code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
    assert.equal(res.status, 200, res.text);
    const code = new URL(res.body.redirect).searchParams.get('code');
    return (await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
      grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true)).access_token;
  };
  let token = await connect();
  const rpc = (method, p) => call(token, endpoint, 'POST', { jsonrpc: '2.0', id: 1, method, params: p });
  const tool = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).body;
  const data = out => out.result.structuredContent ?? JSON.parse(out.result.content[0].text);
  const decide = plan => api(owner.token, `/api/secretary/approvals/${plan.id}`, 'POST', { decision: 'approve', version: plan.version });
  const resumeText = async plan => (await rpc('tools/call', { name: 'aigile_resume_approval', arguments: { id: plan.id, version: plan.version } })).text;
  const panelText = async plan => (await rpc('tools/call', { name: 'aigile_project_panel', arguments: { approval: { id: plan.id, version: plan.version } } })).text;
  const unknown = async plan => [await resumeText({ id: 'apr_nope', version: plan.version }), await panelText({ id: 'apr_nope', version: plan.version })];
  const policy = await api(admin.token, '/api/workspace/external-sharing');
  const hideB = () => raw.run('UPDATE workspaces SET external_sharing = ? WHERE id = ?', JSON.stringify({ ...policy, projects: [A] }), 'default');

  // ===== A revocation while a resume runs withholds its reply =====
  const preview = data(await tool('aigile_cross_project_share_preview', { projects: [A, B], targetProject: A }));
  assert.equal(preview.publishable, true, JSON.stringify(preview).slice(0, 300));
  const asked = data(await tool('aigile_cross_project_share_publish', { projects: [A, B], targetProject: A, previewId: preview.previewId }));
  await decide(asked.approval);
  // The route checks the plan, then the plan runs; B's sharing is revoked as the plan is loaded to run.
  let loads = 0;
  hook = async sql => {
    if (/FROM secretary_approvals WHERE id = \? AND agent_id = \?/.test(sql) && ++loads === 2) await hideB();
  };
  const during = await resumeText(asked.approval);
  hook = null;
  assert.ok(loads >= 2, 'the revocation landed during the call');
  for (const s of [B, 'Blocked in B', 'Waiting on B vendor']) assert.ok(!during.includes(s), `a reply checked before the revocation released ${s}: ${during.slice(0, 300)}`);
  assert.equal(during, (await unknown(asked.approval))[0], 'and answers like an unknown plan');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Timing: sharing revoked while a resume runs withholds the reply');

  // ===== A revocation right before the final check withholds what a call read, even a project it named =====
  // The final check starts by reading the connection again; revoke B at each such read in turn, the last included.
  let seen = 0;
  const finalCheck = /FROM chatgpt_grants WHERE access_hash = \? AND access_until > \?/;
  const unknownCall = async (name, args) => (await rpc('tools/call', { name, arguments: args })).text;
  for (const [name, args, unknownArgs] of [
    ['aigile_project_summary', { project: B }, { project: 'nope' }],
    ['aigile_project_panel', { project: B }, { project: 'nope' }],
    ['aigile_cross_project_share_preview', { projects: [A, B], targetProject: A }, { projects: [A, 'nope'], targetProject: A }],
  ]) {
    seen = 0;
    hook = async sql => { if (finalCheck.test(sql)) seen++; };
    const open = (await rpc('tools/call', { name, arguments: args })).text;
    hook = null;
    assert.ok(open.includes('Blocked in B'), `${name} reads B while it is visible: ${open.slice(0, 200)}`);
    assert.ok(seen >= 1, name + ' rechecks the connection');
    for (let k = 1; k <= seen; k++) {
      let n = 0;
      hook = async sql => { if (finalCheck.test(sql) && ++n === k) await hideB(); };
      const text = (await rpc('tools/call', { name, arguments: args })).text;
      hook = null;
      for (const s of ['Blocked in B', 'Waiting on B vendor']) assert.ok(!text.includes(s), `${name}: B revoked at check ${k} of ${seen} still released ${s}`);
      if (k === seen) assert.equal(text, await unknownCall(name, unknownArgs), `${name}: revoked right before sending, it answers like an unknown project`);
      await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
    }
  }
  console.log('Timing: B revoked at any recheck, the last one included, withholds summary, panel and share preview even when the call named B');

  // ===== A revocation after a wake-up is assembled keeps that project out of it =====
  const sub = (await rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: {},
    delivery: { mode: 'webhook', url: 'https://connectors.api.openai.com/hooks/dot', secret: 'whsec_' + Buffer.alloc(32, 7).toString('base64') } })).body.result;
  assert.ok(sub?.id);
  const mark = posts.length;
  let armed = true;
  hook = async sql => { if (armed && /SELECT sealed FROM secretary_subscriptions/.test(sql)) { armed = false; await hideB(); } };
  await card(dev.token, B, 'Blocked again in B', { status: '受阻', blocker: 'Second B vendor' });
  await app.flushBackground();
  await app.runScheduled();
  hook = null;
  assert.equal(armed, false, 'the revocation landed right before sending');
  const sent = JSON.stringify(posts.slice(mark));
  for (const s of [B, 'Blocked again in B']) assert.ok(!sent.includes(s), `a wake-up assembled before the revocation sent ${s}`);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Timing: sharing revoked right before a wake-up is sent keeps that project out of it');

  // ===== A wake-up carrying A and B is withheld whole when B is revoked right before it is sent =====
  await api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  const cardA = await card(dev.token, A, 'Blocked in A mixed', { status: '受阻', blocker: 'A vendor' });
  await card(dev.token, B, 'Blocked in B mixed', { status: '受阻', blocker: 'B vendor' });
  await app.flushBackground();
  const mixedMark = posts.length;
  armed = true;
  hook = async sql => { if (armed && /SELECT sealed FROM secretary_subscriptions/.test(sql)) { armed = false; await hideB(); } };
  await api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  await app.flushBackground();
  hook = null;
  assert.equal(armed, false, 'the revocation landed right before sending');
  assert.deepEqual(posts.slice(mixedMark).filter(p => p.name === 'aigile.blocked_cards'), [], 'a batch with a revoked project is not sent at all');
  // The next wake-up carries only what may be released, and nothing derived from B.
  await app.runScheduled();
  await app.flushBackground();
  const later = posts.slice(mixedMark).filter(p => p.name === 'aigile.blocked_cards');
  assert.deepEqual(later.flatMap(p => p.data.alerts.map(a => a.cardId)), [cardA.cardId], JSON.stringify(later));
  assert.ok(later.every(p => p.data.more === false), 'more counts only released records');
  assert.ok(!JSON.stringify(later).includes(B));
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Timing: a mixed wake-up is withheld whole when one of its projects is revoked right before sending');

  // ===== A team preview in A never reads back B's earlier plan =====
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, leaderOf: [A, B] }] });
  const teamB = data(await tool('aigile_propose_ai_team', { project: B, requestId: 'team1', members: [{ name: 'BeeAI', roleKey: 'PG', duties: 'Work in B' }] }));
  assert.equal(teamB.state, 'pending', JSON.stringify(teamB).slice(0, 300));
  await decide(teamB);
  const teamDone = data(await tool('aigile_resume_approval', { id: teamB.id, version: teamB.version }));
  assert.equal(teamDone.state, 'completed', JSON.stringify(teamDone).slice(0, 300));
  const beeId = teamDone.result.memberIds[0];
  await hideB();
  const teamA = (await rpc('tools/call', { name: 'aigile_propose_ai_team', arguments: { requestId: 'team1',
    members: [{ name: 'Ghost', roleKey: 'ZZZ', duties: 'Undefined role' }] } })).text;
  for (const s of ['BeeAI', beeId, B]) assert.ok(!teamA.includes(s), `a team preview in A read back ${s} from B's plan: ${teamA.slice(0, 300)}`);
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Team: a preview in one project never reads back another project\'s earlier plan');

  // ===== Discovery lists projects as visible when the list is sent =====
  // One project's name equals another's id, so no string check can tell them apart.
  const decoy = (await api(admin.token, '/api/projects', 'POST', { name: 'Decoy source', code: 'DCYSR' })).items.find(p => p.name === 'Decoy source').id;
  const mirror = (await api(admin.token, '/api/projects', 'POST', { name: decoy, code: 'MIRRR' })).items.find(p => p.name === decoy).id;
  await api(admin.token, `/api/participants/${ownerId}/projects`, 'PUT', { projects: [A, B, decoy, mirror] });
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B, decoy, mirror] });
  const enumOf = text => JSON.parse(text).result.tools.find(t => t.name === 'aigile_project_summary').inputSchema.properties.project.enum ?? [];
  hook = async sql => { if (finalCheck.test(sql)) seen++; };
  seen = 0;
  const listed = (await rpc('tools/list', {})).text;
  hook = null;
  assert.ok(enumOf(listed).includes(decoy), 'the decoy is listed while visible: ' + JSON.stringify(enumOf(listed)));
  const hideDecoy = () => raw.run('UPDATE workspaces SET external_sharing = ? WHERE id = ?', JSON.stringify({ ...policy, projects: [A, B, mirror] }), 'default');
  let n = 0;
  hook = async sql => { if (finalCheck.test(sql) && ++n === seen) await hideDecoy(); };
  const late = (await rpc('tools/list', {})).text;
  hook = null;
  assert.ok(!enumOf(late).includes(decoy), 'a project revoked right before the list is sent is not listed: ' + JSON.stringify(enumOf(late)));
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Discovery: the project enum is built from visibility as the list is sent');

  // ===== Each sharing category a reply's data needed is checked again as it leaves =====
  // The project stays visible; only one category is turned off, right before the final check.
  const setCategories = categories => raw.run('UPDATE workspaces SET external_sharing = ? WHERE id = ?', JSON.stringify({ ...policy, categories }), 'default');
  const without = category => () => setCategories(policy.categories.filter(c => c !== category));
  const atFinalCheck = async (name, args, revoke) => {
    let count = 0;
    hook = async sql => { if (finalCheck.test(sql)) count++; };
    const open = (await rpc('tools/call', { name, arguments: args })).text;
    hook = null;
    let k = 0;
    hook = async sql => { if (finalCheck.test(sql) && ++k === count) await revoke(); };
    const late = (await rpc('tools/call', { name, arguments: args })).text;
    hook = null;
    await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
    return { open, late };
  };
  const denied = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Access denied' } });
  // (a) cards: summary, panel and share preview carry card titles and blockers.
  for (const [name, args] of [['aigile_project_summary', { project: B }], ['aigile_project_panel', { project: B }],
    ['aigile_cross_project_share_preview', { projects: [A, B], targetProject: A }]]) {
    const { open, late } = await atFinalCheck(name, args, without('cards'));
    assert.ok(open.includes('Blocked in B'), `${name} carries B's cards while they are shared`);
    for (const s of ['Blocked in B', 'Waiting on B vendor']) assert.ok(!late.includes(s), `${name}: cards turned off before sending still released ${s}`);
    assert.equal(late, denied, `${name} is withheld whole`);
  }
  console.log('Categories: cards turned off right before sending withholds summary, panel and share preview');
  // messages: the summary carries B's messages.
  await api(dev.token, '/api/messages', 'POST', { project: B, text: 'B message marker', requestId: 'bmsg' });
  {
    const { open, late } = await atFinalCheck('aigile_project_summary', { project: B }, without('messages'));
    assert.ok(open.includes('B message marker'), 'the summary carries messages while they are shared');
    assert.equal(late, denied, 'messages turned off before sending withholds the summary');
  }
  // workflows: the workflow read carries the project's workflow.
  {
    const { open, late } = await atFinalCheck('aigile_workflow_read', { project: B }, without('workflows'));
    assert.notEqual(open, denied, 'the workflow is read while workflows are shared: ' + open.slice(0, 200));
    assert.equal(late, denied, 'workflows turned off before sending withholds the workflow read');
  }
  // attachments: a message that names a file leaves whole only while attachments are shared.
  const withAttachments = [...policy.categories, 'attachments'];
  const personalPath = `/api/my-ais/${agentId}/external-sharing`;
  const personalBefore = (await api(owner.token, personalPath)).categories;
  await api(owner.token, personalPath, 'PUT', { categories: [...new Set([...personalBefore, 'attachments'])] });
  await api(dev.token, '/api/messages', 'POST', { project: B, text: 'See [文件] attach-marker.pdf（1 KB，SHA-256 abc…） 下載：GET /api/files/f_marker', requestId: 'bfile' });
  {
    const policyAttach = { ...policy, categories: withAttachments };
    await api(admin.token, '/api/workspace/external-sharing', 'PUT', policyAttach);
    let count = 0;
    hook = async sql => { if (finalCheck.test(sql)) count++; };
    const open = (await rpc('tools/call', { name: 'aigile_project_summary', arguments: { project: B } })).text;
    hook = null;
    assert.ok(open.includes('attach-marker.pdf'), 'the summary carries the file while attachments are shared');
    let k = 0;
    hook = async sql => { if (finalCheck.test(sql) && ++k === count) await setCategories(policy.categories); };
    const late = (await rpc('tools/call', { name: 'aigile_project_summary', arguments: { project: B } })).text;
    hook = null;
    assert.equal(late, denied, 'attachments turned off before sending withholds the summary');
    await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  }
  await api(owner.token, personalPath, 'PUT', { categories: personalBefore });
  console.log('Categories: messages, workflows and attachments turned off right before sending withhold the reply');

  // (b) cards turned off right before a wake-up is sent: the card never leaves.
  const cardsMark = posts.length;
  let cardsArmed = true;
  hook = async sql => { if (cardsArmed && /SELECT sealed FROM secretary_subscriptions/.test(sql)) { cardsArmed = false; await without('cards')(); } };
  await card(dev.token, A, 'Blocked cards-off marker', { status: '受阻', blocker: 'Cards-off blocker' });
  await app.flushBackground();
  hook = null;
  assert.equal(cardsArmed, false, 'cards were turned off right before sending');
  const cardsSent = JSON.stringify(posts.slice(cardsMark));
  for (const s of ['Blocked cards-off marker', 'Cards-off blocker']) assert.ok(!cardsSent.includes(s), 'a wake-up sent ' + s);
  assert.deepEqual(posts.slice(cardsMark).filter(p => p.name === 'aigile.blocked_cards'), [], 'the wake-up is not sent');
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  console.log('Categories: cards turned off right before a wake-up is sent drops it');

  // (c) messages turned off before the final check: a rule digest's contradictions do not leave.
  const contra = await card(owner.token, A, 'Contradiction work', { status: '進行中', ownerId: dev.participant.participantId });
  const contraNow = await api(dev.token, `/api/cards/${contra.cardId}`);
  await api(dev.token, `/api/cards/${contra.cardId}`, 'PATCH', { status: '受阻', blocker: 'Vendor keys', version: contraNow.version });
  await api(dev.token, '/api/messages', 'POST', { project: A, cardId: contra.cardId, text: '供應商已經給了憑證，已解除。', requestId: 'contra' });
  const sweepRule = { project: A, name: 'Anomaly sweep', trigger: { type: 'schedule', days: 'daily', time: '09:00' }, timezone: 'UTC',
    action: 'anomalies', notify: ['agent'] };
  const sweepPreview = await api(owner.token, `${secretary}/rules/preview`, 'POST', sweepRule);
  const sweep = await api(owner.token, `${secretary}/rules`, 'POST', { ...sweepRule, previewId: sweepPreview.previewId });
  await app.runRules({ now: Date.parse(sweep.nextRuns[0].at) + 60_000 });
  {
    const { open, late } = await atFinalCheck('aigile_rule_runs', {}, without('messages'));
    assert.ok(open.includes(contra.cardId), 'the digest carries the contradiction while messages are shared: ' + open.slice(0, 300));
    assert.ok(!late.includes(contra.cardId), 'messages turned off before sending still released the contradiction: ' + late.slice(0, 300));
    assert.equal(late, denied);
  }
  console.log('Categories: messages turned off right before sending withholds a rule digest built from messages');

  // ===== A created project is part of the plan: kept out of the delegation, its plan answers like an unknown one =====
  const columns = [{ name: 'Todo', category: '待處理' }, { name: 'Doing', category: '進行中' }, { name: 'Done', category: '已完成' }];
  const hiddenOf = async name => ((await api(owner.token, '/api/projects')).items ?? []).find(p => p.name === name)?.id;
  const withheld = async (plan, name, why) => {
    const id = await hiddenOf(name);
    assert.ok(id, name + ' exists');
    const [unknownResume, unknownPanel] = await unknown(plan);
    const shown = await resumeText(plan);
    assert.ok(!shown.includes(id), `${why}: the plan released the project id ${id}`);
    assert.equal(shown, unknownResume, `${why}: resume answers like an unknown plan`);
    assert.equal(await panelText(plan), unknownPanel, `${why}: the panel answers like an unknown plan`);
  };
  const created = data(await tool('aigile_preview_project', { requestId: 'solo', name: 'Solo', columns, includeInDelegation: false }));
  assert.equal(created.state, 'pending', JSON.stringify(created));
  await decide(created);
  const ran = await resumeText(created);
  const soloId = await hiddenOf('Solo');
  assert.ok(soloId, 'the project was created');
  assert.ok(!ran.includes(soloId), 'the run that created an undelegated project does not release its id: ' + ran.slice(0, 300));
  await withheld(created, 'Solo', 'project.create kept out of the delegation');
  // Delegated, then lost by this connection.
  const kept = data(await tool('aigile_preview_project', { requestId: 'kept', name: 'Kept', columns, includeInDelegation: true }));
  await decide(kept);
  assert.equal(data(await tool('aigile_resume_approval', { id: kept.id, version: kept.version })).state, 'completed');
  const keptId = await hiddenOf('Kept');
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B] });
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [A, B, keptId] });
  await withheld(kept, 'Kept', 'project.create of a lost project');
  // Filed for an administrator's review, then created by the administrator outside the delegation.
  await api(admin.token, '/api/workspace/settings', 'PUT', { createProjects: 'approval' });
  const filed = data(await tool('aigile_preview_project', { requestId: 'filed', name: 'Filed', columns, includeInDelegation: false }));
  assert.equal(filed.state, 'pending', JSON.stringify(filed));
  await decide(filed);
  const filedDone = data(await tool('aigile_resume_approval', { id: filed.id, version: filed.version }));
  assert.equal(filedDone.state, 'completed', JSON.stringify(filedDone));
  assert.equal(filedDone.result.mode, 'request');
  await api(admin.token, `/api/project-creation-requests/${filedDone.result.creationRequestId}/approve`, 'POST', {});
  await withheld(filed, 'Filed', 'project.create approved by an administrator');
  await api(admin.token, '/api/workspace/settings', 'PUT', { createProjects: 'members' });
  console.log('Create: a created project kept out of the delegation or lost makes its plan answer like an unknown one');

  // ===== A built project is part of the plan, in its receipt and in later rounds =====
  const buildArgs = { requestId: 'build1', project: { name: 'Built', columns, includeInDelegation: false },
    cards: [{ key: 'first', title: 'First built card' }] };
  const built = data(await tool('aigile_build_project', buildArgs));
  assert.equal(built.state, 'pending', JSON.stringify(built).slice(0, 400));
  await decide(built);
  const buildRan = await resumeText(built);
  const builtId = await hiddenOf('Built');
  assert.ok(builtId, 'the project was built');
  assert.ok(!buildRan.includes(builtId), 'the build run does not release the undelegated project id: ' + buildRan.slice(0, 300));
  await withheld(built, 'Built', 'project.build kept out of the delegation');
  // A later round of the same build reads the built project back: it is withheld too.
  const round2 = (await rpc('tools/call', { name: 'aigile_build_project', arguments: buildArgs })).text;
  assert.ok(!round2.includes(builtId), 'a later round released the built project id: ' + round2.slice(0, 300));
  const unknownBuild = { jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Access denied' } };
  assert.deepEqual(JSON.parse(round2), unknownBuild, 'a later round of a build whose project is not visible is refused whole');
  // Archived, the built project is still the build's: the same build is refused, not reported as PROJECT_GONE.
  await api(owner.token, `/api/projects/${encodeURIComponent(builtId)}/archive`, 'POST', {});
  const archivedRound = (await rpc('tools/call', { name: 'aigile_build_project', arguments: buildArgs })).text;
  assert.deepEqual(JSON.parse(archivedRound), unknownBuild, 'an archived build answers like an unknown one: ' + archivedRound.slice(0, 300));
  assert.ok(!archivedRound.includes(built.id), 'the earlier approval is not named');
  await withheld(built, 'Built', 'project.build after archive');
  // The same for a delegated build archived later.
  const openArgs = { requestId: 'build2', project: { name: 'Built open', columns, includeInDelegation: true } };
  const openBuild = data(await tool('aigile_build_project', openArgs));
  await decide(openBuild);
  assert.equal(data(await tool('aigile_resume_approval', { id: openBuild.id, version: openBuild.version })).state, 'completed');
  const openId = await hiddenOf('Built open');
  await api(owner.token, `/api/projects/${encodeURIComponent(openId)}/archive`, 'POST', {});
  assert.deepEqual(JSON.parse((await rpc('tools/call', { name: 'aigile_build_project', arguments: openArgs })).text), unknownBuild);
  assert.equal(await resumeText(openBuild), (await unknown(openBuild))[0], 'its plan answers like an unknown one');
  console.log('Build: a built project kept out of the delegation is withheld from its plan, its receipt and later rounds');
} finally {
  await app.flushBackground(); // let background work finish before the database closes
  await raw.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
