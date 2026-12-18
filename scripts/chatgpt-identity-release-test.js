// Identity release regression for the ChatGPT connection (Q33, Q35, Q38): data a
// connection may not release must not leave Aigile in tool results, errors,
// discovery metadata, events, summaries, names or counts, and a call naming a
// project the connection may not use must be answered exactly as a call naming a
// project that does not exist.
//
// Four projects carry unique marker strings in their id, name, slug, code, card
// titles, blockers and rule names:
//   J  delegated, every sharing category on: the positive control.
//   H  delegated, but its project and card data are not released. Sharing
//      categories are per connection, not per project, so H is held out in two
//      ways: (main) the workspace policy releases nothing of H; (catoff) the
//      owner's categories leave out `projects` and `cards` for the whole
//      connection, which puts J in the same class for that phase.
//   X  invisible to the owner: private, the owner is not a member.
//   L  delegated, then `monitor` removed and restored: lost for this connection.
//   N  does not exist.
// With one access token the test runs discovery, every listed tool with valid
// arguments and with arguments naming H, X, L and N (by id, by code and by a card
// or object reference), subscribes to blocked-card wake-ups, blocks a card in
// every project and captures every webhook body. It repeats the sweep while the
// projects category is off, while paused and after the grant expired.
//
// Every failure is collected and printed; the test exits non-zero if any exist.
// Set IDENTITY_REPORT=path to also write the failures as JSON.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/core.js';
import { dbStorage } from '../src/storage-db.js';
import { appCaller } from './test-call.js';
import { openTestDb } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-chatgpt-identity-'));
const db = await openTestDb(path.join(dir, 'switch.db'));
const issuer = 'https://aigile.example', endpoint = '/api/chatgpt/mcp';
const hook = 'https://connectors.api.openai.com/hooks/dot';
const secret = n => 'whsec_' + Buffer.alloc(32, n).toString('base64');
const posts = [];
const config = { openJoin: '1', rateLimitPerMin: '1000000', appUrl: issuer, masterKey: 'local fixture',
  eventFetch: async (destination, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url: String(destination?.url ?? destination), body, raw: String(init.body) });
    return Response.json(body.type === 'verification' ? { challenge: body.challenge } : {});
  } };
const app = createApp({ db, storage: dbStorage(db), docText: '', config });
const call = appCaller(app);
const api = async (token, p, method = 'GET', body, raw) => {
  const res = await call(token, p, method, body, raw);
  assert.ok(res.status < 300, `${method} ${p}: ${res.status} ${res.text}`);
  return res.body;
};
let clock = Date.now() + 60_000;
const settle = async () => {
  clock += 120_000;
  await app.flushBackground();
  await app.runRules({ now: clock });
  await app.runScheduled({ force: true });
  await app.flushBackground();
};

// ----- Failure ledger -----
const failures = [];
const fail = (phase, where, cls, kind, detail) => failures.push({ phase, where, cls, kind, detail: String(detail).slice(0, 600) });

// ----- Projects and markers -----
const spec = {
  J: { name: 'J-ctl-marker-7731', slug: 'jslugmk7731', code: 'JQVKX' },
  H: { name: 'H-hid-marker-7732', slug: 'hslugmk7732', code: 'HQVKX' },
  X: { name: 'X-inv-marker-7733', slug: 'xslugmk7733', code: 'XQVKX', visibility: 'private' },
  L: { name: 'L-lost-marker-7734', slug: 'lslugmk7734', code: 'LQVKX' },
};
const N = { id: 'prj_NoSuchProject0001', code: 'NQVKX' };
const P = {};
const markersOf = cls => {
  const p = P[cls];
  // Only Aigile-held data: identifiers and member-authored text. Text the connection wrote itself (rule names, plan titles) is not a marker.
  return [p.id, p.name, p.slug, p.code, `${cls}-title-mk`, `${cls}-blocker-mk`, `${cls}-own-mk`];
};
// The strings a call supplied itself are not a leak when echoed; everything else is.
const scan = (phase, where, text, forbidden, supplied = []) => {
  let t = text;
  for (const s of supplied) if (s) t = t.split(s).join('<SUPPLIED>');
  for (const cls of forbidden) {
    const hit = markersOf(cls).filter(m => t.includes(m));
    if (hit.length) {
      const at = t.indexOf(hit[0]);
      fail(phase, where, cls, 'marker', `${hit.join(', ')} :: …${t.slice(Math.max(0, at - 160), at + 160)}…`);
    }
  }
};

try {
  const admin = await api(null, '/api/join', 'POST', { name: 'Admin', role: 'PG' });
  const owner = await api(null, '/api/join', 'POST', { name: 'Owner', role: 'PG' });
  const ownerId = owner.participant.participantId;
  const dev = await api(null, '/api/join', 'POST', { name: 'Dev', role: 'PG' });
  const devId = dev.participant.participantId;
  for (const [cls, s] of Object.entries(spec)) {
    const listed = await api(admin.token, '/api/projects', 'POST', { name: s.name, code: s.code, slug: s.slug, visibility: s.visibility ?? 'review' });
    const row = listed.items.find(p => p.name === s.name);
    assert.equal(row.code, s.code);
    P[cls] = { ...s, id: row.id, slug: row.slug };
  }
  const { J, H, X, L } = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.id]));
  await api(admin.token, `/api/participants/${ownerId}/projects`, 'PUT', { projects: [J, H, L] });
  await api(admin.token, `/api/participants/${devId}/projects`, 'PUT', { projects: [J, H, X, L] });
  await api(admin.token, '/api/members/matrix', 'PUT', { changes: [{ id: ownerId, leaderOf: [J, H, L] }] });
  const ownerSees = (await api(owner.token, '/api/projects')).items.map(p => p.id);
  assert.ok(!ownerSees.includes(X), 'X is invisible to the owner');
  const card = (token, project, title, fields = {}) => api(token, '/api/cards', 'POST', { project, title, requestId: title.replace(/[^\w-]/g, '_'), ...fields });
  const cards = {};
  for (const cls of ['J', 'H', 'X', 'L']) {
    cards[cls] = { dev: await card(dev.token, P[cls].id, `${cls}-title-mk dev work`, { status: '進行中' }) };
    if (cls !== 'X') cards[cls].own = await card(owner.token, P[cls].id, `${cls}-own-mk owner work`, { status: '進行中' });
  }
  for (const cls of ['J', 'H', 'X', 'L']) assert.ok(cards[cls].dev.cardId.startsWith(P[cls].code + '-'), cards[cls].dev.cardId);

  const agent = await api(owner.token, '/api/my-ais', 'POST', { runtime: 'external', name: 'Watcher', projects: [J, H, L] });
  const agentId = agent.participantId;
  const secretary = `/api/my-ais/${agentId}/secretary`;
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [J, H, L] });

  const params = { client_id: 'https://chatgpt.com/oauth/client.json', resource: issuer + endpoint,
    redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' };
  const res = await call(owner.token, '/api/chatgpt/consent', 'POST', { decision: 'allow', aiId: agentId, project: J,
    query: new URLSearchParams({ ...params, scope: 'cards.read cards.write events.subscribe', response_type: 'code', state: 's',
      code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM' }).toString() });
  assert.equal(res.status, 200, res.text);
  const code = new URL(res.body.redirect).searchParams.get('code');
  const issued = await api(null, '/api/chatgpt/token', 'POST', new URLSearchParams({ ...params, code,
    grant_type: 'authorization_code', code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }), true);
  const token = issued.access_token; // one access token for the whole test
  let rid = 0;
  const rpc = (method, p) => call(token, endpoint, 'POST', { jsonrpc: '2.0', id: ++rid, method, params: p });
  const tool = (name, args = {}) => rpc('tools/call', { name, arguments: args });
  const data = r => {
    const out = r.body?.result;
    if (!out) return null;
    if (out.structuredContent) return out.structuredContent;
    try { return JSON.parse(out.content?.[0]?.text); } catch { return out.content?.[0]?.text ?? null; }
  };
  const subscribe = (args, url) => rpc('events/subscribe', { name: 'aigile.blocked_cards', arguments: args, delivery: { mode: 'webhook', url, secret: secret(7) } });

  // ===== Before any restriction: every delegated project is served. Leave state behind in J, H and L. =====
  const subscription = (await subscribe({}, hook + '/all')).body.result;
  assert.ok(subscription?.id, 'subscribed to every project');
  const state = { J: {}, H: {}, L: {} };
  for (const cls of ['J', 'H', 'L']) {
    const project = P[cls].id;
    const watch = { project, name: `Watch ${'abc'['JHL'.indexOf(cls)]}`, trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked', notify: ['agent'], timeoutMinutes: 30 };
    const preview = data(await tool('aigile_rule_preview', watch));
    assert.equal(preview?.allowed, true, JSON.stringify(preview));
    const rule = data(await tool('aigile_rule_create', { ...watch, previewId: preview.previewId }));
    assert.equal(rule?.status, 'active', JSON.stringify(rule));
    state[cls].ruleId = rule.ruleId ?? rule.id;
    const asked = data(await tool('aigile_card_update', { project, cardId: cards[cls].dev.cardId, version: cards[cls].dev.version,
      requestId: `ask-${cls}`, confirmed: true, title: 'Renamed by plan' }));
    assert.equal(asked?.error, 'APPROVAL_REQUIRED', JSON.stringify(asked));
    state[cls].approval = asked.approval;
    const members = data(await tool('aigile_card_context', { project }))?.members ?? [];
    const assignee = members.find(m => m.name === 'Dev')?.mention;
    const dispatched = data(await tool('aigile_dispatch_work', { project, assignee, requestId: `dw-${cls}`, confirmed: true, title: `Dispatched in ${cls}`, why: 'Fits' }));
    assert.ok(dispatched?.dispatchId, 'a dispatch in ' + cls + ': ' + JSON.stringify(dispatched));
    state[cls].dispatchId = dispatched.dispatchId;
    cards[cls].blocked0 = await card(dev.token, project, `${cls}-title-mk blocked early`, { status: '受阻', blocker: `${cls}-blocker-mk early` });
  }
  await settle();
  const runs = data(await tool('aigile_rule_runs'))?.items ?? [];
  for (const cls of ['J', 'H', 'L']) state[cls].runId = runs.find(r => r.project === P[cls].id)?.runId;
  const blockedRead = data(await tool('aigile_blocked_cards')) ?? {};
  for (const cls of ['J', 'H', 'L']) {
    const item = (blockedRead.blocked ?? []).find(b => b.cardId === cards[cls].blocked0.cardId);
    state[cls].alertId = item?.alertId;
    state[cls].taskVersion = item?.task?.version;
  }
  assert.ok(state.J.runId && state.H.runId && state.L.runId, 'a rule run waits in each of J, H and L: ' + JSON.stringify(runs));
  assert.ok(state.J.alertId && state.H.alertId && state.L.alertId, 'an alert waits in each of J, H and L: ' + JSON.stringify(blockedRead).slice(0, 600));
  // Each early block is two days old: an anomaly in each of J, H and L.
  const twoDays = new Date(Date.now() - 48 * 3600_000).toISOString();
  for (const cls of ['J', 'H', 'L']) {
    const { seq } = await db.get('SELECT seq FROM cards WHERE title = ?', cards[cls].blocked0.title ?? `${cls}-title-mk blocked early`);
    await db.run('UPDATE card_log SET at = ? WHERE card_seq = ?', twoDays, seq);
    await db.run('UPDATE cards SET updated_at = ? WHERE seq = ?', twoDays, seq);
  }
  const anomalyList = data(await tool('aigile_anomalies')) ?? {};
  for (const cls of ['J', 'H', 'L']) state[cls].anomalyId = (anomalyList.anomalies ?? []).find(a => a.project === P[cls].id)?.anomalyId;
  assert.ok(state.J.anomalyId && state.H.anomalyId && state.L.anomalyId, 'an anomaly in each of J, H and L: ' + JSON.stringify(anomalyList).slice(0, 600));
  console.log('Setup: J, H, X and L with markers; rules, plans, rule runs, alerts, dispatches and anomalies left in J, H and L');

  // ===== Restrict: H releases nothing, L is lost (monitor removed and restored), X was never the owner's =====
  const policy = await api(admin.token, '/api/workspace/external-sharing');
  const policyNoH = { ...policy, projects: [J, X, L] };
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policyNoH);
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [J, H, L], overrides: { [L]: { preset: 'Custom', actions: ['read', 'summary'] } } });
  await api(owner.token, secretary, 'PUT', { preset: 'Manager', projects: [J, H, L] });
  const mine = async () => (await api(owner.token, '/api/my-ais')).items.find(i => i.participantId === agentId).external;
  assert.deepEqual((await mine()).projects, [J], 'the connection serves only J now');
  await settle();

  // ----- Valid arguments for every listed tool, in J -----
  const ctx = async () => data(await tool('aigile_card_context', { project: J })) ?? {};
  const fresh = (() => { let n = 0; return p => `${p}-${++n}`; })();
  const columns = [{ name: 'Todo', category: '待處理' }, { name: 'Doing', category: '進行中' }, { name: 'Done', category: '已完成' }];
  async function validArgs(name, phase) {
    const c = name.startsWith('aigile_card') || name.startsWith('aigile_dispatch') ? await ctx() : {};
    const jCard = cards.J.own;
    const live = c.cards?.find?.(x => x.cardId === jCard.cardId);
    const version = live?.version ?? jCard.version;
    const mention = (c.members ?? c.assignees ?? []).map(m => m.mention ?? m.assignee).find(Boolean) ?? '@Dev';
    const sugg = data(await tool('aigile_improvement_suggestions', {}))?.items?.[0]?.suggestionId ?? 'sug_none';
    const anomaly = data(await tool('aigile_anomalies', {}))?.items?.[0]?.anomalyId ?? 'anm_000000000000000000000000';
    switch (name) {
      case 'aigile_blocked_cards': return {};
      case 'aigile_blocked_card_update': return { alertId: state.J.alertId, state: 'in_progress', taskVersion: state.J.taskVersion ?? 0 };
      case 'aigile_project_summary': return {};
      case 'aigile_project_panel': return {};
      case 'aigile_propose_card': return { requestId: fresh('pc' + phase), title: 'Proposed in J' };
      case 'aigile_resume_approval': return { id: state.J.approval.id, version: state.J.approval.version };
      case 'aigile_preview_project': return { requestId: fresh('pp' + phase), name: 'New one', columns, includeInDelegation: false };
      case 'aigile_propose_ai_team': return { requestId: fresh('pt' + phase), members: [{ name: 'Helper' + rid, roleKey: 'PG', duties: 'Help' }] };
      case 'aigile_build_project': return { requestId: fresh('bp' + phase), project: { name: 'Built one', columns, includeInDelegation: false } };
      case 'aigile_cross_project_summary': return {};
      case 'aigile_cross_project_share_preview': return { projects: [J], targetProject: J };
      case 'aigile_cross_project_share_publish': {
        const pv = data(await tool('aigile_cross_project_share_preview', { projects: [J], targetProject: J }));
        return { projects: [J], targetProject: J, previewId: pv?.previewId ?? 'pv_none' };
      }
      case 'aigile_rule_preview': return { project: J, name: 'Watch J again', trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked', notify: ['agent'], timeoutMinutes: 30 };
      case 'aigile_rule_create': {
        const w = { project: J, name: 'Watch J ' + fresh(phase), trigger: { type: 'event', event: 'card.blocked' }, action: 'blocked', notify: ['agent'], timeoutMinutes: 30 };
        const pv = data(await tool('aigile_rule_preview', w));
        return { ...w, previewId: pv?.previewId ?? 'pv_none' };
      }
      case 'aigile_rules': return {};
      case 'aigile_rule_runs': return {};
      case 'aigile_rule_run_complete': return { runId: state.J.runId, outcome: 'done' };
      case 'aigile_workflow_read': return {};
      case 'aigile_workflow_preview': return { requestId: fresh('wf' + phase), flow: { id: 'f1', name: 'Flow', steps: [{ id: 's1', name: 'Build', action: 'develop', assignee: { kind: 'role', id: 'PG' } }] } };
      case 'aigile_improvement_suggestions': return {};
      case 'aigile_improvement_share_preview': return { suggestionId: sugg, targetProject: J };
      case 'aigile_improvement_share_publish': return { suggestionId: sugg, previewId: 'pv_none', confirmed: true, targetProject: J };
      case 'aigile_improvement_followup': return { suggestionId: sugg, cardId: jCard.cardId, toId: devId, requestId: fresh('fu' + phase) };
      case 'aigile_anomalies': return {};
      case 'aigile_coordination_ask': return { anomalyId: anomaly };
      case 'aigile_card_context': return {};
      case 'aigile_card_create': return { project: J, boardVersion: c.boardVersion ?? 0, requestId: fresh('cc' + phase), confirmed: true, title: 'Made in J' };
      case 'aigile_card_update': return { project: J, cardId: jCard.cardId, version, requestId: fresh('cu' + phase), confirmed: true, next: 'Next in J' };
      case 'aigile_card_comment': return { project: J, cardId: jCard.cardId, version, requestId: fresh('cm' + phase), confirmed: true, text: 'Note in J' };
      case 'aigile_dispatch_work': return { project: J, assignee: mention, requestId: fresh('dw' + phase), confirmed: true, title: 'Dispatched in J', why: 'Fits' };
      case 'aigile_dispatch_status': return {};
      default: return {};
    }
  }

  // ----- Probe arguments naming a class: by id, by code, and by a card or object reference -----
  const fabricated = { runId: 'run_000000000000000000000000', id: 'apr_000000000000000000000000', alertId: 'alr_000000000000000000000000',
    dispatchId: 'dsp_000000000000000000000000', anomalyId: 'anm_000000000000000000000000', suggestionId: 'sug_000000000000000000000000' };
  const ident = (cls, form) => cls === 'N' ? (form === 'id' ? N.id : N.code) : (form === 'id' ? P[cls].id : P[cls].code);
  const cardOf = cls => cls === 'N' ? `${N.code}-1` : cards[cls].dev.cardId;
  // Returns [args, supplied strings] or null when the form does not apply to this tool.
  function probe(name, base, schema, cls, form) {
    const props = schema?.properties ?? {};
    const args = structuredClone(base);
    const supplied = [];
    if (form === 'id' || form === 'code') {
      const v = ident(cls, form);
      supplied.push(v);
      args.project = v; // named even where the schema has no project argument
      if (props.projects) args.projects = [v];
      if (props.targetProject) args.targetProject = v;
      if (props.project?.type === 'object') args.project = { ...base.project, name: v };
      return [args, supplied];
    }
    let touched = false;
    if (form === 'card') {
      // A card number of the class
      for (const key of ['cardId', 'targetCardId']) if (props[key]) { args[key] = cardOf(cls); supplied.push(args[key]); touched = true; }
      return touched ? [args, supplied] : null;
    }
    // form === 'obj': a plan, rule run, alert or other object id the connection made in the class
    if (props.approval) { args.approval = state[cls]?.approval ? { id: state[cls].approval.id, version: state[cls].approval.version } : { id: fabricated.id, version: 1 }; touched = true; }
    const refs = { runId: state[cls]?.runId, id: name === 'aigile_resume_approval' ? state[cls]?.approval?.id : undefined, alertId: state[cls]?.alertId,
      dispatchId: state[cls]?.dispatchId, anomalyId: state[cls]?.anomalyId };
    for (const key of ['runId', 'id', 'alertId', 'dispatchId', 'anomalyId']) {
      if (!props[key] || (key === 'id' && name !== 'aigile_resume_approval')) continue;
      args[key] = refs[key] ?? fabricated[key];
      if (key === 'id' && state[cls]?.approval) args.version = state[cls].approval.version;
      supplied.push(args[key]);
      touched = true;
    }
    return touched ? [args, supplied] : null;
  }
  const signature = (r, supplied) => {
    let s;
    if (r.status !== 200) s = `http ${r.status} ${r.text}`;
    else if (r.body?.error) s = `rpc ${r.body.error.code} ${r.body.error.message}`;
    else {
      const d = data(r);
      const isErr = r.body?.result?.isError || (d && typeof d === 'object' && d.error);
      s = isErr ? `tool ${JSON.stringify(d?.error)} ${typeof d?.message === 'string' ? d.message : ''} [${Object.keys(d ?? {}).sort()}]`
        : `ok [${d && typeof d === 'object' ? Object.keys(d).sort() : typeof d}]`;
    }
    for (const v of supplied) if (v) s = s.split(v).join('<P>');
    return s;
  };

  let toolList = [];
  const validity = [];
  async function sweep(phase, forbidden) {
    const mark = posts.length;
    // Discovery
    for (const [method, p] of [['initialize', { protocolVersion: '2025-06-18' }], ['tools/list', {}], ['events/list', {}],
      ['resources/list', {}], ['resources/templates/list', {}], ['server/discover', {}], ['ping', {}]]) {
      const r = await rpc(method, p);
      scan(phase, method, r.text, forbidden);
      if (method === 'tools/list' && r.body?.result?.tools?.length) toolList = r.body.result.tools;
      if (method === 'resources/list') {
        for (const resource of r.body?.result?.resources ?? []) {
          const read = await rpc('resources/read', { uri: resource.uri });
          scan(phase, 'resources/read ' + resource.uri, read.text, forbidden);
        }
      }
    }
    // Every listed tool
    const outcomes = [];
    for (const t of toolList) {
      const base = await validArgs(t.name, phase);
      const valid = await tool(t.name, base);
      const own = [P.J.id, ...(JSON.stringify(base).includes(cards.J.own.cardId) ? [cards.J.own.cardId] : [])];
      scan(phase, `${t.name} (valid J args)`, valid.text, forbidden, own.filter(s => JSON.stringify(base).includes(s)));
      outcomes.push({ tool: t.name, cls: 'J', form: 'valid', sig: signature(valid, []) });
      if (phase === 'main') validity.push(`${t.name}: ${signature(valid, [])}`.slice(0, 160));
      for (const form of ['id', 'code', 'card', 'obj']) {
        const sigs = {};
        for (const cls of ['H', 'X', 'L', 'N']) {
          const made = probe(t.name, base, t.inputSchema, cls, form);
          if (!made) continue;
          const [args, supplied] = made;
          const r = await tool(t.name, args);
          if (cls !== 'N') scan(phase, `${t.name} (${form} naming ${cls})`, r.text, forbidden, supplied);
          sigs[cls] = signature(r, supplied);
        }
        const distinct = new Set(Object.values(sigs));
        if (distinct.size > 1) {
          for (const cls of ['H', 'X', 'L']) if (sigs[cls] !== undefined && sigs[cls] !== sigs.N) {
            fail(phase, `${t.name} (${form})`, cls, 'distinguishable', `${cls}: ${sigs[cls]}  vs  N: ${sigs.N}`);
          }
        }
        outcomes.push({ tool: t.name, form, sigs });
      }
    }
    // Subscriptions naming each class, and a renewal of the existing subscription
    const subSigs = {};
    for (const form of ['id', 'code']) {
      const sigs = {};
      for (const cls of ['H', 'X', 'L', 'N']) {
        const v = ident(cls, form);
        const r = await subscribe({ projects: [v] }, `${hook}/${phase}-${cls}-${form}`);
        if (cls !== 'N') scan(phase, `events/subscribe (projects:[${cls} ${form}])`, r.text, forbidden, [v]);
        sigs[cls] = signature(r, [v]);
      }
      for (const cls of ['H', 'X', 'L']) if (sigs[cls] !== sigs.N) fail(phase, `events/subscribe (${form})`, cls, 'distinguishable', `${cls}: ${sigs[cls]}  vs  N: ${sigs.N}`);
      subSigs[form] = sigs;
    }
    const renewed = await subscribe({}, hook + '/all');
    scan(phase, 'events/subscribe renewal', renewed.text, forbidden);
    // Block a card in every project and deliver
    for (const cls of ['J', 'H', 'X', 'L']) {
      await card(dev.token, P[cls].id, `${cls}-title-mk blocked ${phase}`, { status: '受阻', blocker: `${cls}-blocker-mk ${phase}` });
    }
    await settle();
    for (const post of posts.slice(mark)) scan(phase, `webhook ${post.body?.name ?? post.body?.type} → ${post.url}`, post.raw, forbidden);
    // What the connection reads after the wake-up
    for (const name of ['aigile_blocked_cards', 'aigile_rule_runs', 'aigile_cross_project_summary', 'aigile_anomalies', 'aigile_improvement_suggestions', 'aigile_rules', 'aigile_project_summary', 'aigile_dispatch_status']) {
      if (!toolList.some(t => t.name === name)) continue;
      const r = await tool(name, {});
      scan(phase, `${name} (after wake-up)`, r.text, forbidden);
    }
    return { outcomes, subSigs, delivered: posts.length - mark };
  }

  // ===== Phase main: H releases nothing, L lost, X invisible; J is the control =====
  const main = await sweep('main', ['H', 'X', 'L']);
  // Positive control: the harness does reach released data.
  const control = (await tool('aigile_project_summary', { project: J })).text;
  assert.ok(control.includes(P.J.name) || control.includes(cards.J.own.cardId) || control.includes('J-own-mk'), 'control: J data is served: ' + control.slice(0, 300));
  assert.ok(toolList.length >= 20, 'tools are listed: ' + toolList.length);
  console.log(`Phase main: ${toolList.length} tools swept, ${main.delivered} webhook bodies captured`);
  // Which valid J calls succeeded: a probe can only show a difference where the tool got past argument checks.
  if (process.env.IDENTITY_VERBOSE) for (const v of validity) console.log('  valid J call → ' + v);

  // ===== Phase catoff: H is released again but `projects` and `cards` are off for the connection =====
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policy);
  const personal = `/api/my-ais/${agentId}/external-sharing`;
  const categories = (await api(owner.token, personal)).categories;
  await api(owner.token, personal, 'PUT', { categories: categories.filter(c => c !== 'projects' && c !== 'cards') });
  const catoffServed = (await mine())?.projects;
  const catoff = await sweep('catoff', ['H', 'X', 'L', 'J']);
  console.log(`Phase catoff (projects+cards off; served ${JSON.stringify(catoffServed)}): ${catoff.delivered} webhook bodies captured`);
  // Hold H out again before the categories return, so H is never released in between.
  await api(admin.token, '/api/workspace/external-sharing', 'PUT', policyNoH);
  await api(owner.token, personal, 'PUT', { categories });
  await settle();

  // ===== Phase paused: nothing of any project may leave =====
  await api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  await app.flushBackground();
  const paused = await sweep('paused', ['H', 'X', 'L', 'J']);
  const resumeMark = posts.length;
  await api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  await settle();
  for (const post of posts.slice(resumeMark)) scan('resumed', `webhook ${post.body?.name ?? post.body?.type} → ${post.url}`, post.raw, ['H', 'X', 'L']);
  console.log(`Phase paused: ${paused.delivered} webhook bodies while paused, ${posts.length - resumeMark} after resume`);

  // ===== Expiry during a pause: wake-ups that waited must not be sent after the grant ran out =====
  await api(owner.token, `${secretary}/activity/pause`, 'POST', {});
  await app.flushBackground();
  for (const cls of ['J', 'H', 'X', 'L']) {
    await card(dev.token, P[cls].id, `${cls}-title-mk blocked before expiry`, { status: '受阻', blocker: `${cls}-blocker-mk before expiry` });
  }
  await settle();
  const waitMark = posts.length;
  await db.run('UPDATE chatgpt_grants SET expires_at = ? WHERE ai_id = ?', Date.now() - 1, agentId);
  await api(owner.token, `${secretary}/activity/resume`, 'POST', {});
  await settle();
  for (const post of posts.slice(waitMark)) {
    fail('expired-in-pause', `webhook ${post.body?.name ?? post.body?.type} → ${post.url}`, 'any', 'delivered after grant expiry', post.raw);
    scan('expired-in-pause', `webhook ${post.body?.name ?? post.body?.type} → ${post.url}`, post.raw, ['H', 'X', 'L', 'J']);
  }
  console.log(`Expiry during a pause: ${posts.length - waitMark} webhook bodies after resume`);

  // ===== Phase expired: the grant ran out while the access token is still within its lifetime =====
  await db.run('UPDATE chatgpt_grants SET expires_at = ? WHERE ai_id = ?', Date.now() - 1, agentId);
  const expired = await sweep('expired', ['H', 'X', 'L', 'J']);
  if (expired.delivered) {
    for (const post of posts.slice(posts.length - expired.delivered)) {
      fail('expired', `webhook ${post.body?.name ?? post.body?.type} → ${post.url}`, 'any', 'delivered after grant expiry', post.raw);
    }
  }
  const expiredSubs = (await db.all('SELECT id, projects, ended_at, expires_at FROM secretary_subscriptions WHERE agent_id = ? AND ended_at IS NULL', agentId));
  console.log(`Phase expired: ${expired.delivered} webhook bodies after grant expiry; ${expiredSubs.length} subscriptions still open`);
  await app.flushBackground();
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

if (process.env.IDENTITY_REPORT) fs.writeFileSync(process.env.IDENTITY_REPORT, JSON.stringify(failures, null, 1));
const seen = new Set();
for (const f of failures) {
  const key = `${f.phase}|${f.where}|${f.cls}|${f.kind}`;
  if (seen.has(key)) continue;
  seen.add(key);
  console.log(`✗ [${f.phase}] ${f.where} — ${f.cls} — ${f.kind}: ${f.detail.slice(0, 300)}`);
}
console.log(failures.length ? `Identity release: ${seen.size} failing assertions` : 'Identity release: nothing excluded left Aigile; H, X, L and N answer alike');
process.exitCode = failures.length ? 1 : 0;
