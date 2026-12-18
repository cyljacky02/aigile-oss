import { NOTE } from './cards.js';
import { chatGPTMcp } from './chatgpt-mcp.js';
import { checkTunnel } from './chatgpt-tunnel.js';
import { filterExternalSharing, sharingCategories, stillReleasable } from './external-sharing.js';
import { registerTestEvents, trackingReadiness } from './chatgpt-events.js';
import { summaryAccess, projectSummary, SummaryCursorError } from './project-summary.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { chatGPTProposals } from './chatgpt-proposals.js';
import { registerBlockedTracking, surfaceHint } from './secretary-tracking.js';
import { projectPanel, PANEL_TOOL } from './chatgpt-panel.js';
import { chatGPTProjects } from './chatgpt-projects.js';
import { chatGPTTeam } from './chatgpt-team.js';
import { chatGPTWorkflows } from './chatgpt-workflows.js';
import { chatGPTBuild } from './chatgpt-build.js';
import { hasScope, INTERNAL_ORIGIN } from './chatgpt-scope.js';
import { recordSource, recordSources, traced, tracedSources, untraced } from './release-provenance.js';

const CLIENT = 'https://chatgpt.com/oauth/client.json';
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ACCESS_SECONDS = 600;
const GRANT_MS = 30 * 86400_000;
const MCP = '/api/chatgpt/mcp';
const PRM = '/.well-known/oauth-protected-resource';
const AUTH_SERVER = '/.well-known/oauth-authorization-server';
// Frozen: a ChatGPT plugin's scopes cannot be edited after creation, so a new scope forces plugin recreation.
const permissions = ['cards.read', 'events.subscribe', 'cards.write'];
const scopes = [...permissions, 'offline_access'];
// Tools whose own string `project` argument names the project they act in. Other
// project tools get an optional `project` argument from the connection instead.
const OWN_PROJECT = new Set(['aigile_card_create', 'aigile_card_update', 'aigile_card_comment', 'aigile_dispatch_work',
  'aigile_rule_preview', 'aigile_rule_create']);
// Tools that span every project the connection serves, or plan a new one.
const ALL_PROJECTS = new Set(['aigile_rule_runs', 'aigile_build_project']);
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);

// A deployment's issuer is configuration, never a caller-supplied Host header.
// testTools turns on the test card and test event, which only a test or a live
// harness needs; a normal connection never lists them.
export function registerChatGPT({ route, appUrl, tunnel, json, db, readJson, requireHuman, myAi, projectsOf, summarySources, summaryMaxPages, ruleOperations,
  eventFetch, encrypt, decrypt, testTools = false,
  workspaceOf, select, checkActor, limit, seqOfCardId, pubNo, newToken, tokenKey, b64url, audit, ApiError,
  withWorkspaceWrite, approvals, cardGuard, createCard, crossOperations, projectBuilder, team, workflows, actAs, improvementOperations, anomalyOperations, cardOperations, trackingReady,
  buildPlanner, sha256 }) {
  let issuer;
  try {
    const url = new URL(appUrl);
    if (url.protocol === 'https:') issuer = url.origin;
  } catch { /* Local and unconfigured servers do not advertise OAuth. */ }
  const resource = tunnel ? 'https://tunnel-service.gateway.unified-0.internal.api.openai.org/v1/mcp/' + tunnel.id : issuer && issuer + MCP;
  const proposals = chatGPTProposals({ db, approvals, allowed, cardGuard, createCard });
  const projectPlans = chatGPTProjects({ db, approvals, allowed, builder: projectBuilder });
  const teamPlans = team && chatGPTTeam({ db, approvals, allowed, team });
  const buildPlans = buildPlanner && chatGPTBuild({ db, approvals, allowed, builder: buildPlanner, sha256 });
  // Plans run outside an MCP request (the owner's decision), so internal calls use the configured origin.
  const workflowTools = chatGPTWorkflows({ db, approvals, allowed, workflows, select, ApiError,
    actAs: (actor, method, path, body) => actAs(actor, issuer || INTERNAL_ORIGIN, method, path, body) });
  const cardWrites = cardOperations({ allowed });
  const open = { open: true };
  const unavailable = () => json(503, { error: 'temporarily_unavailable' });
  const metadata = () => issuer ? json(200, {
    resource, authorization_servers: [issuer], scopes_supported: permissions, bearer_methods_supported: ['header'],
  }) : unavailable();
  route('GET', PRM, metadata, open);
  route('GET', PRM + MCP, metadata, open);
  route('GET', AUTH_SERVER, () => issuer ? json(200, {
    issuer, authorization_endpoint: issuer + '/chatgpt/authorize', token_endpoint: issuer + '/api/chatgpt/token',
    revocation_endpoint: issuer + '/api/chatgpt/revoke', response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'], scopes_supported: scopes,
  }) : unavailable(), open);
  const challenge = () => json(401, { error: 'invalid_token' }, {
    'WWW-Authenticate': 'Bearer resource_metadata="' + (tunnel?.local || issuer) + PRM + MCP + '", scope="cards.read", error="invalid_token"',
  });
  route('GET', MCP, () => new Response(null, { status: 405, headers: { Allow: 'POST' } }), open);

  // One connection serves every project it may serve now. Each call runs in one of
  // them: the connection's home project unless the call names another (or names a
  // card, plan or rule run that belongs to another). Tool families see a grant
  // scoped to that project, so every per-project check stays where it was.
  route('POST', MCP, async ({ req, base }) => {
    if (!issuer) return unavailable();
    const bearer = /^Bearer ([\w-]{43})$/i.exec(req.headers.get('authorization') || '');
    if (!bearer) return challenge();
    const hash = await tokenKey(bearer[1]);
    const grant = await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ?', hash);
    if (!grant || grant.access_until <= Date.now()) return challenge();
    limit(grant.ai_id);
    // Every reply records where its data came from; see release-provenance.js.
    const who = { agentId: grant.ai_id, ownerId: grant.owner_id, workspaceId: grant.workspace_id };
    return (await traced(who, () => answer(req, base, hash, grant, who))).value;
  }, open);

  async function answer(req, base, hash, grant, who) {
    // A pause keeps the connection: the token still authenticates and each tool refuses on its own.
    const projects = await held(grant);
    if (!projects.length) return challenge();
    const msg = await readJson(req, 256 * 1024);
    const has = scope => hasScope(grant, scope);
    const subscribe = has('events.subscribe');
    if (!subscribe && typeof msg?.method === 'string' && msg.method.startsWith('events/')) {
      return json(403, { error: 'insufficient_scope' }, { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="events.subscribe"' });
    }
    const home = projects.includes(grant.project) ? grant.project : projects[0];
    // Client hints label the execution surface in activity and read progress; they never authorize.
    const meta = msg?.params?._meta;
    const hints = { userAgent: req.headers.get('user-agent'), session: plain(meta) ? meta['openai/session'] : undefined };
    const current = async () => db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ? AND access_until > ?', hash, Date.now());
    const modern = req.headers.get('MCP-Protocol-Version') === '2026-07-28';
    // The projects this call may name; every reply is checked again as it leaves.
    const visible = await visibleOf(grant);
    const scope = async () => { const now = await current(); return now ? visibleOf(now) : []; };
    // Building the tool families reads nothing out; only running a tool does.
    const options = project => untraced(() => toolsFor({ ...grant, project }, { hash, base, hints, projects, visible, scope, subscribe, current, modern }));
    const valid = msg?.jsonrpc === '2.0' && msg.id != null;
    const denial = () => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32001, message: 'Access denied' } });
    const echoed = new Set();
    const supplied = (v, depth = 0) => {
      if (typeof v === 'string') echoed.add(v);
      else if (v && typeof v === 'object' && depth < 10) for (const x of Object.values(v)) supplied(x, depth + 1);
    };
    supplied(msg?.params?.arguments);
    // Visibility as it is when the reply leaves, not as it was when the call arrived.
    const visibleNow = async () => { const now = await current(); return now ? visibleOf(now) : []; };
    // The whole reply is withheld unless every release decision it relied on still holds as it
    // leaves: each project still visible, and each action and sharing category its data needed
    // still allowed. A project the call named itself is no exception. Ids are also never named.
    const reply = async out => {
      if (!out) return new Response(null, { status: 202 });
      const sources = tracedSources();
      const fresh = await untraced(visibleNow);
      const released = sources.every(s => fresh.includes(s.identity.project)) && await stillReleasable(db, sources)
        && await untraced(async () => !(await releaseGate(grant, fresh)).leaks(out, echoed) && await plansShown(grant, out, fresh));
      if (released) return json(200, out);
      await db.batch([record(grant, 'release', 'withheld')]);
      return json(200, denial());
    };

    if (valid && msg.method === 'tools/list') return untraced(async () => {
      // The same tool may be listed for several projects; the first listing wins.
      const homeOptions = await options(home);
      const first = await chatGPTMcp(msg, homeOptions);
      const tools = new Map();
      const add = (list, scoped) => { for (const t of list) if (!tools.has(t.name)) tools.set(t.name, { tool: t, scoped }); };
      add(first.result.tools, homeOptions.scoped);
      for (const project of projects) {
        if (project === home) continue;
        const more = await options(project);
        add((await chatGPTMcp(msg, more)).result.tools, more.scoped);
      }
      // Discovery names a project only while its project data may be shared as the list is sent,
      // so never while paused: every enum and default is built from visibility read last.
      const list = [...tools.values()];
      const fresh = await visibleNow();
      first.result.tools = list.map(({ tool, scoped }) => scoped.has(tool.name) ? withProject(tool, fresh, home) : tool);
      // A tool whose own text would still name another project is not listed at all.
      const gateNow = await releaseGate(grant, fresh);
      first.result.tools = first.result.tools.filter(tool => !gateNow.leaks(tool));
      return json(200, first);
    });
    if (valid && msg.method === 'tools/call') {
      const name = msg.params?.name, args = msg.params?.arguments;
      const homeOptions = await options(home);
      // Refuse before resolving anything: a project, card, plan or rule run this call may
      // not name now (unknown, hidden, lost, unshared or paused) gets one and the same answer.
      if (plain(args) && await untraced(() => outside(grant, name, args, visible))) return json(200, denial());
      // The parts of a plan this secretary wrote itself may be repeated back; nothing Aigile rendered into it.
      // Every project the plan carries is a source of the reply.
      const planId = name === 'aigile_resume_approval' ? args?.id : name === PANEL_TOOL && plain(args?.approval) ? args.approval.id : null;
      const plan = typeof planId === 'string' && await planOf(grant, planId);
      if (plan) {
        const { projects: carried, authored } = await untraced(() => approvals.scope(plan));
        for (const s of authored) echoed.add(s);
        recordSources(who, carried);
      }
      if (!homeOptions.scoped.has(name) || !plain(args)) return reply(await chatGPTMcp(msg, homeOptions));
      const own = OWN_PROJECT.has(name);
      if (!own && args.project !== undefined && typeof args.project !== 'string') return json(200, denial());
      // A plan always runs in its own project; a card number or rule run names its project.
      const project = typeof args.project === 'string' ? args.project
        : await planProject(grant, name, args) ?? await projectOf(grant, name, args) ?? home;
      // The tool acts in this project: its reply depends on it staying visible.
      recordSource(who, project);
      const call = own ? msg : { ...msg, params: { ...msg.params, arguments: Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'project')) } };
      return reply(await chatGPTMcp(call, project === home ? homeOptions : await options(project)));
    }
    return reply(await chatGPTMcp(msg, await options(home)));
  }

  // The projects this connection may name now: served under the current rights (so
  // none while paused, none it lost) and with their project data released.
  async function visibleOf(g) {
    const out = [];
    for (const project of await served(g)) if (await releases(g, project, 'projects')) out.push(project);
    return out;
  }
  // Whether a call refers to anything outside the visible projects: a project id, a
  // list of them, a card number, a plan or a rule run. Unknown references count as outside.
  async function outside(g, name, args, visible) {
    const shown = new Set(visible);
    // Only the call's own project arguments: a plan's content (such as members asked for in
    // other projects) is judged by its tool, which never tells existing from unknown there.
    const refs = [];
    for (const key of ['project', 'targetProject']) if (typeof args[key] === 'string') refs.push(args[key]);
    if (Array.isArray(args.projects)) refs.push(...args.projects.filter(p => typeof p === 'string'));
    if (refs.some(p => !shown.has(p))) return true;
    // Malformed references are left to each tool's own argument check.
    for (const key of ['cardId', 'targetCardId']) {
      if (typeof args[key] === 'string' && !shown.has(await cardProject(g, args[key]))) return true;
    }
    // A plan is shown only while every project whose data it carries is visible, whatever its state.
    const planId = name === 'aigile_resume_approval' ? args.id : name === PANEL_TOOL && plain(args.approval) ? args.approval.id : undefined;
    if (typeof planId === 'string') {
      const plan = await planOf(g, planId);
      if (!plan || !(await approvals.scope(plan)).projects.every(p => shown.has(p))) return true;
    }
    if (name === 'aigile_rule_run_complete' && typeof args.runId === 'string' && !shown.has(await projectOf(g, name, { runId: args.runId }))) return true;
    return false;
  }
  async function planOf(g, id) {
    return db.get('SELECT * FROM secretary_approvals WHERE id = ? AND agent_id = ? AND owner_id = ? AND workspace_id = ?',
      id, g.ai_id, g.owner_id, g.workspace_id);
  }
  // Every plan a reply shows (any object with an id, an action and a change) carries only
  // visible projects' data; a tool that echoes an older plan cannot release a lost source.
  async function plansShown(g, out, visible) {
    const found = [];
    const find = (v, depth = 0) => {
      if (!v || typeof v !== 'object' || depth > 20) return;
      if (typeof v.action === 'string' && 'change' in v) found.push(v);
      for (const x of Object.values(v)) find(x, depth + 1);
    };
    find(out);
    const shown = new Set(visible);
    for (const v of found) {
      const plan = typeof v.id === 'string' && await planOf(g, v.id);
      // A stored plan by its row, receipt included; a preview without one by what it shows.
      const { projects } = plan ? await approvals.scope(plan) : await approvals.scopeOf(v.action, v.change, v.result ?? null, null);
      if (!projects.every(p => shown.has(p))) return false;
    }
    return true;
  }
  // One gate for project identity on everything that leaves through this connection:
  // a reply may not carry the id of a project that is not visible now, nor its name as
  // a project name or a key. A reply that would is withheld whole. Free text such as a
  // card title that happens to mention a name is not a project reference.
  async function releaseGate(g, visible) {
    const rows = await db.all('SELECT id, name FROM projects WHERE workspace_id = ?', g.workspace_id);
    const shown = new Set(visible);
    const shownTokens = new Set(rows.filter(r => shown.has(r.id)).flatMap(r => [r.id, r.name]));
    const hidden = rows.filter(r => !shown.has(r.id));
    const ids = hidden.map(r => r.id).filter(id => id && !shownTokens.has(id));
    const names = new Set(hidden.map(r => r.name).filter(n => n && !shownTokens.has(n)));
    const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameKeys = new Set(['project', 'projectName', 'targetProject']);
    // echoed: strings the call itself supplied; repeating them back reveals nothing, as
    // long as the tool treats an unknown value the same way (the route refuses project arguments first).
    const leaks = (value, echoed = new Set()) => {
      const own = ids.filter(id => !echoed.has(id));
      const pattern = own.length ? new RegExp(`(?:^|[^A-Za-z0-9_-])(?:${own.map(escape).join('|')})(?=$|[^A-Za-z0-9_-])`) : null;
      const hiddenName = n => names.has(n) && !echoed.has(n);
      const named = (v, depth = 0) => {
        if (!v || typeof v !== 'object' || depth > 40) return false;
        return Object.entries(v).some(([k, x]) => hiddenName(k)
          || (typeof x === 'string' ? nameKeys.has(k) && hiddenName(x) : named(x, depth + 1)));
      };
      return (!!pattern && pattern.test(JSON.stringify(value))) || named(value);
    };
    return { leaks };
  }
  async function cardProject(g, cardId) {
    if (cardId.length > 40) return null;
    const seq = await seqOfCardId(cardId.trim());
    return Number.isSafeInteger(seq) ? (await db.get(`SELECT c.project FROM cards c JOIN projects p ON p.id = c.project
      WHERE c.seq = ? AND p.workspace_id = ?`, seq, g.workspace_id))?.project ?? null : null;
  }

  // The optional project argument every project tool takes on a connection. It lists
  // only the visible projects; the default is named only if listed.
  function withProject(tool, named, home) {
    if (OWN_PROJECT.has(tool.name)) return tool;
    const schema = tool.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false };
    const project = named.length
      ? { type: 'string', enum: named, description: 'Project id to work in. Omit for the default project'
        + (named.includes(home) ? ` ${home}.` : '.') }
      : { type: 'string', description: 'Project id to work in. Omit for the default project.' };
    return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties, project } } };
  }
  // One sharing category of one project is released to this connection now, under the current rights.
  async function releases(g, project, category) {
    return untraced(async () => (await filterExternalSharing(db, { agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project,
      service: 'chatgpt', action: 'read' }, [{ categories: [category], value: project }])).length > 0);
  }

  // The project of the secretary's own plan a call continues or shows, if any.
  async function planProject(g, name, args) {
    const approval = name === 'aigile_resume_approval' ? args.id : name === PANEL_TOOL && plain(args.approval) ? args.approval.id : null;
    if (typeof approval !== 'string') return null;
    return (await db.get('SELECT project FROM secretary_approvals WHERE id = ? AND agent_id = ? AND owner_id = ? AND workspace_id = ?',
      approval, g.ai_id, g.owner_id, g.workspace_id))?.project ?? null;
  }
  // The project a call refers to without naming it: the card or rule run it acts on.
  async function projectOf(g, name, args) {
    if (name === 'aigile_rule_run_complete' && typeof args.runId === 'string') {
      return (await db.get(`SELECT s.project FROM secretary_rule_runs r JOIN secretary_rules s ON s.id = r.rule_id
        WHERE r.id = ? AND s.agent_id = ? AND s.owner_id = ? AND s.workspace_id = ?`, args.runId, g.ai_id, g.owner_id, g.workspace_id))?.project ?? null;
    }
    if (typeof args.cardId === 'string') return cardProject(g, args.cardId);
    return null;
  }

  // Every tool family for one call, built for a grant scoped to one served project.
  // visible: the projects the call may name; scope() lists them again under the current grant.
  async function toolsFor(g, { hash, base, hints, visible, scope, subscribe, current, modern }) {
    const has = scope => hasScope(g, scope);
    const readCard = async () => {
      const at = new Date().toISOString();
      const [changed] = await db.batch([
        ['UPDATE chatgpt_grants SET verified_at = ? WHERE access_hash = ? AND access_until > ? AND expires_at > ?', [at, hash, Date.now(), Date.now()]],
        record(g, 'read', 'ok'),
      ]);
      return changed ? sharedNumber(g) : null;
    };
    // The summary rides on cards.read; the secretary delegation and sharing settings decide per project.
    const access = has('cards.read') && await summaryAccess(db, g);
    const readSummary = access && (async cursor => {
      const agent = await db.get('SELECT * FROM participants WHERE id = ?', g.ai_id);
      let data;
      try {
        data = await projectSummary({ db, grant: g, agent, pubNo, access, cursor, maxPages: summaryMaxPages, ...summarySources });
      } catch (error) {
        if (error instanceof SummaryCursorError) return { invalid: true };
        if (error instanceof ApiError) return null;
        throw error;
      }
      // Recheck after reading: a revocation during the read must not release the result.
      const now = await current();
      const released = !!now && await allowed({ ...now, project: g.project }) && !!await summaryAccess(db, { ...now, project: g.project });
      // A tool call does not say whether a person or a background run asked for it.
      await recordSecretaryActivity(db, { workspaceId: g.workspace_id, ownerId: g.owner_id, agentId: g.ai_id,
        project: g.project, action: 'summary', result: released ? 'allowed' : 'refused', basis: 'consent', source: 'unknown' });
      if (!released) return null;
      await db.run('UPDATE chatgpt_grants SET verified_at = ? WHERE access_hash = ? AND access_until > ?', new Date().toISOString(), hash, Date.now());
      return { data };
    });
    const events = testTools && subscribe && testEvents;
    // Writes need the write scope, the current delegation and the owner's decision in Aigile.
    const writers = has('cards.write')
      ? [proposals(g), projectPlans(g), ...(teamPlans ? [teamPlans(g)] : []), ...(buildPlans ? [buildPlans(g)] : [])] : [];
    const writer = name => writers.find(w => w.tools.some(tool => tool.name === name));
    const proposing = writers.length ? { tools: writers.flatMap(w => w.tools), call: (name, args) => writer(name).call(name, args) } : null;
    // Spanning tools recheck the connection itself before release; each project is checked inside.
    const released = async () => connected(await current());
    // Cross-project reads ride on cards.read; sharing them back into Aigile needs cards.write.
    const cross = crossOperations(g, base, released, scope);
    // Workflow reads ride on cards.read; previews and plans need cards.write.
    const flows = await workflowTools(g, { write: has('cards.write') });
    const improveTools = improvementOperations?.(g, base, released, scope);
    // A follow-up writes its approval plan directly; shares post through the board, which fences its own writes.
    const improve = improveTools && { ...improveTools, call: (name, args) => name === 'aigile_improvement_followup'
      ? withWorkspaceWrite(g.workspace_id, () => improveTools.call(name, args)) : improveTools.call(name, args) };
    // Anomaly reads ride on cards.read; asking a member posts through the board and needs cards.write.
    const anomalyTools = anomalyOperations?.(g, released, scope);
    const anomalies = anomalyTools && { ...anomalyTools,
      call: (name, args) => withWorkspaceWrite(g.workspace_id, () => anomalyTools.call(name, args)) };
    const writes = proposing ? cardWrites(g) : null;
    const cards = writes && { names: writes.names, tools: writes.tools,
      call: (name, args) => withWorkspaceWrite(g.workspace_id, () => writes.call(name, args)) };
    const ruleTools = ruleOperations?.(g, { surface: surfaceHint(hints.userAgent), projects: visible });
    const rules = ruleTools && { ...ruleTools, call: (name, args) => withWorkspaceWrite(g.workspace_id, () => ruleTools.call(name, args)) };
    // The panel reads through the summary, card and workflow tools above; it has no data path of its own.
    const panel = { issuer, call: args => projectPanel({ issuer, args, readSummary,
      context: cards && (() => cards.call('aigile_card_context', {})),
      projectName: async () => (await db.get('SELECT name FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL', g.project, g.workspace_id))?.name ?? null,
      tools: async () => [...(proposing ? proposing.tools.map(t => t.name) : []), ...(flows?.tools ?? []).map(t => t.name),
        ...(cards ? (await cards.tools()).map(t => t.name) : [])] }) };
    // Tools that act in one project take the project argument; spanning tools do not.
    const scoped = new Set(['aigile_project_summary', PANEL_TOOL, ...(proposing ? proposing.tools.map(t => t.name) : []),
      ...(flows?.names ?? []), ...(cards ? cards.names : []), ...(rules ? rules.names : [])].filter(n => !ALL_PROJECTS.has(n)));
    return { events, subscribe, tracking: subscribe && tracking.forGrant(g, hints), grant: g, readCard: testTools && readCard, readSummary,
      cross, rules, improve, anomalies, cards, panel, scoped, modern,
      workflows: { ...flows, call: (name, args) => withWorkspaceWrite(g.workspace_id, () => flows.call(name, args)) },
      approvals: proposing && { tools: proposing.tools,
        call: (name, args) => withWorkspaceWrite(g.workspace_id, () => proposing.call(name, args)) } };
  }

  const bad = (error = 'invalid_request') => json(400, { error });
  const invalidGrant = () => bad('invalid_grant');
  const params = text => {
    const q = new URLSearchParams(text);
    if (new Set(q.keys()).size !== q.size) return {};
    return Object.fromEntries(q);
  };
  const record = (g, action, result, actor = g.ai_id) => audit({ id: actor, workspace_id: g.workspace_id },
    'chatgpt.' + action, g.ai_id, g.project, { owner: g.owner_id, result });
  const testEvents = testTools && registerTestEvents({ route, db, requireHuman, myAi, readJson, workspaceOf, json,
    eventFetch, encrypt, decrypt, tokenKey, audit, allowed });
  const tracking = registerBlockedTracking({ db, route, requireHuman, myAi, workspaceOf, tokenKey, encrypt, decrypt, eventFetch,
    audit, allowed: connected, kept: async g => (await held(g)).length > 0, lost: lostOf,
    gateFor: async g => releaseGate(g, await visibleOf(g)), visibleFor: visibleOf, served, pubNo, ApiError, ready: trackingReady, withWorkspaceWrite });

  // The test card a grant may carry, in the project it was consented in.
  async function heldCard(g) {
    const card = await db.get(`SELECT c.seq, c.project, c.proj_no FROM cards c JOIN projects p ON p.id = c.project
      WHERE c.uid = ? AND c.type <> ? AND c.created_by = ?
      AND p.workspace_id = ? AND p.deleted_at IS NULL AND p.archived = 0`, g.card_uid, NOTE, g.owner_id, g.workspace_id);
    return card && pubNo(card) === g.card_number ? card : null;
  }
  async function sharedNumber(g, rightsOnly = false) {
    const card = g.card_uid && await heldCard(g);
    if (!card) return null;
    const [number] = await filterExternalSharing(db, {
      agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project: card.project,
      service: 'chatgpt', action: 'read',
    }, [{ categories: ['cards'], value: g.card_number }], { rightsOnly });
    return number;
  }

  // The connection itself: its resource, lifetime and read scope, an active owner
  // and the owner's enabled external agent. Never resolve a grant by title, a
  // reused project number or a client-supplied workspace header.
  async function principals(g) {
    if (!g || g.resource !== resource || g.expires_at <= Date.now() || !hasScope(g, 'cards.read')) return null;
    const owner = await db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", g.owner_id);
    if (!owner) return null;
    try {
      await checkActor(owner, g.provider);
      const me = await select(owner, g.workspace_id);
      const ai = await myAi(me, g.ai_id, { allowExternal: true });
      if (!ai.is_external || ai.status !== 'disconnected') return null;
      return { me, ai };
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  }
  // One project is served while both principals are in it, the secretary's
  // delegation lets it read there and the sharing settings release something of
  // it; each tool still filters its own data categories. A project the connection
  // lost (its owner or agent left it, or it was archived) stays lost until the
  // owner consents again, even when access comes back.
  async function serves(g, who, project, lost, rightsOnly) {
    if (lost.has(project) || !projectsOf(who.me).includes(project) || !projectsOf(who.ai).includes(project)) return false;
    return (await filterExternalSharing(db, { agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project,
      service: 'chatgpt', action: 'read' }, sharingCategories.map(c => ({ categories: [c], value: c })), { rightsOnly })).length > 0;
  }
  const lostKey = hash => ['chatgpt-lost:' + hash + ':', 'chatgpt-lost:' + hash + ';'];
  async function lostOf(g) {
    if (!g.code_hash) return new Set();
    const [from, to] = lostKey(g.code_hash);
    return new Set((await db.all('SELECT key FROM app_settings WHERE key >= ? AND key < ?', from, to)).map(r => r.key.slice(from.length)));
  }
  // Every project the connection serves now, in board order. A grant that carries
  // a test card serves nothing once the card's project is not served or the card
  // can no longer be shared, as when it was bound to that one project.
  // rightsOnly ignores the owner's pause: see held().
  // Deciding what is served releases nothing, so it is never a source.
  function served(g, options) {
    return untraced(() => servedNow(g, options));
  }
  async function servedNow(g, { rightsOnly = false } = {}) {
    const who = await principals(g);
    if (!who) return [];
    const lost = await lostOf(g);
    const rows = await db.all(`SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL AND archived = 0
      AND id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`, g.workspace_id, JSON.stringify(projectsOf(who.ai)));
    const out = [];
    for (const { id } of rows) if (await serves(g, who, id, lost, rightsOnly)) out.push(id);
    if (g.card_uid) {
      const card = await heldCard(g);
      if (!card || !out.includes(card.project) || !await sharedNumber(g, rightsOnly)) return [];
    }
    return out;
  }
  // The projects the connection keeps, by rights alone. A pause defers work, a lost
  // right ends it: while paused the token still authenticates and refreshes, and
  // every tool refuses through served(), allowed() or its own secretary checks.
  async function held(g) {
    return served(g, { rightsOnly: true });
  }
  // The connection is usable while it serves at least one project.
  async function connected(g) {
    return (await served(g)).length > 0;
  }
  // The connection serves the grant's project now.
  async function allowed(g) {
    return !!g && typeof g.project === 'string' && !!g.project && (await served(g)).includes(g.project);
  }

  route('POST', '/api/chatgpt/consent', async ({ req, me }) => {
    requireHuman(me);
    if (!issuer) return unavailable();
    const body = await readJson(req, 16384);
    const q = params(body?.query);
    if (q.client_id !== CLIENT || q.redirect_uri !== CALLBACK || q.response_type !== 'code' || !q.state ||
        q.resource !== resource || q.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(q.code_challenge)) return bad();
    const requested = (q.scope || '').split(' ');
    if (!requested.includes('cards.read') || requested.some(s => !scopes.includes(s))) return bad('invalid_scope');
    const redirect = fields => json(200, { redirect: CALLBACK + '?' + new URLSearchParams({ ...fields, state: q.state, iss: issuer }) });
    if (body.decision === 'deny') return redirect({ error: 'access_denied' });
    const text = v => typeof v === 'string' && v;
    if (body.decision !== 'allow' || !text(body.aiId) || (body.project !== undefined && !text(body.project))
      || (body.cardId !== undefined && !text(body.cardId))) return bad();
    // The connection serves every project the delegation and sharing allow; the
    // chosen project is only its default. A test card is optional.
    const g = { ai_id: body.aiId, owner_id: me.id, workspace_id: workspaceOf(me), provider: me.loginProvider, project: '',
      card_uid: '', card_number: '', resource, scope: q.scope, expires_at: Date.now() + GRANT_MS };
    const projects = await served(g);
    g.project = body.project ?? projects[0];
    if (!projects.includes(g.project)) return json(403, { error: 'access_denied' });
    if (body.cardId) {
      const seq = await seqOfCardId(body.cardId);
      const card = Number.isSafeInteger(seq) && await db.get('SELECT uid, project FROM cards WHERE seq = ?', seq);
      if (!card || card.project !== g.project) return json(403, { error: 'access_denied' });
      Object.assign(g, { card_uid: card.uid, card_number: body.cardId });
      if (!await allowed(g)) return json(403, { error: 'access_denied' });
    }
    const code = newToken();
    const old = await db.get('SELECT code_hash FROM chatgpt_grants WHERE ai_id = ?', g.ai_id);
    await db.batch([
      ...(old?.code_hash ? [['DELETE FROM app_settings WHERE key >= ? AND key < ?', lostKey(old.code_hash)]] : []),
      forget(g.ai_id),
      [`INSERT INTO chatgpt_grants (ai_id, owner_id, workspace_id, provider, project, card_uid, card_number, resource, scope, challenge, code_hash, code_until, expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [g.ai_id, g.owner_id, g.workspace_id, g.provider, g.project, g.card_uid, g.card_number,
        resource, g.scope, q.code_challenge, await tokenKey(code), Date.now() + 120000, g.expires_at]],
      record(g, 'consent', 'allowed', me.id),
    ]);
    return redirect({ code });
  });

  const forget = id => ['DELETE FROM chatgpt_grants WHERE ai_id = ?', [id]];
  async function revoke(g, reason) {
    if (g) await db.batch([
      ['DELETE FROM chatgpt_grants WHERE code_hash = ?', [g.code_hash]],
      ['DELETE FROM app_settings WHERE key >= ? AND key < ?', lostKey(g.code_hash)],
      record(g, 'disconnect', reason),
    ]);
  }
  route('POST', '/api/my-ais/:id/disconnect', async ({ me, params }) => {
    requireHuman(me);
    const ai = await myAi(me, params.id, { allowExternal: true });
    if (!ai.is_external) return bad();
    await revoke(await db.get('SELECT * FROM chatgpt_grants WHERE ai_id = ?', ai.id), 'owner');
    return { connection: 'disconnected' };
  });
  route('POST', '/api/chatgpt/revoke', async ({ req }) => {
    const q = params(await req.text());
    if (q.client_id !== CLIENT) return bad('invalid_client');
    if (!q.token) return bad();
    const hash = await tokenKey(q.token);
    await revoke(await db.get('SELECT * FROM chatgpt_grants WHERE refresh_hash = ? OR access_hash = ?', hash, hash), 'client');
    return json(200, {});
  }, open);

  async function rotate(g, previous) {
    if (!(await held(g)).length) return invalidGrant();
    const access = newToken(), refresh = newToken();
    const until = Math.min(Date.now() + ACCESS_SECONDS * 1000, g.expires_at);
    // Retain the code digest as a grant identifier. Only the first exchange can set access_hash.
    const guard = previous ? 'refresh_hash = ?' : 'access_hash IS NULL AND code_until > ?';
    const [changed] = await db.batch([
      [`UPDATE chatgpt_grants SET access_hash = ?, refresh_hash = ?, access_until = ?
        WHERE code_hash = ? AND expires_at > ? AND ${guard}`,
      [await tokenKey(access), await tokenKey(refresh), until, g.code_hash, Date.now(), previous || Date.now()]],
      ...(previous ? [
        ['DELETE FROM chatgpt_used_refresh WHERE expires_at <= ?', [Date.now()]],
        ['INSERT INTO chatgpt_used_refresh (token_hash, grant_hash, expires_at) VALUES (?,?,?) ON CONFLICT(token_hash) DO NOTHING', [previous, g.code_hash, g.expires_at]],
      ] : []),
    ]);
    if (!changed) {
      if (previous) await revoke(g, 'refresh_reuse');
      return invalidGrant();
    }
    return json(200, { access_token: access, refresh_token: refresh, token_type: 'Bearer',
      expires_in: Math.ceil((until - Date.now()) / 1000), scope: g.scope });
  }

  route('POST', '/api/chatgpt/token', async ({ req }) => {
    if (!issuer) return unavailable();
    const q = params(await req.text());
    if (q.client_id !== CLIENT) return bad('invalid_client');
    if (q.resource !== resource) return bad('invalid_target');
    if (q.grant_type === 'refresh_token' && q.refresh_token) {
      const hash = await tokenKey(q.refresh_token);
      const g = await db.get('SELECT * FROM chatgpt_grants WHERE refresh_hash = ?', hash);
      if (!g) {
        await revoke(await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = (SELECT grant_hash FROM chatgpt_used_refresh WHERE token_hash = ?)', hash), 'refresh_reuse');
        return invalidGrant();
      }
      if (q.scope && q.scope !== g.scope) return bad('invalid_scope');
      return rotate(g, hash);
    }
    if (q.grant_type !== 'authorization_code') return bad('unsupported_grant_type');
    if (!q.code || q.redirect_uri !== CALLBACK || !/^[A-Za-z0-9._~-]{43,128}$/.test(q.code_verifier)) return invalidGrant();
    const hash = await tokenKey(q.code);
    const g = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', hash);
    const proof = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(q.code_verifier));
    if (!g || g.access_hash || g.code_until <= Date.now() || g.challenge !== b64url(new Uint8Array(proof))) return invalidGrant();
    return rotate(g);
  }, open);

  // Connectivity belongs to the deployment; it never creates or revokes a grant.
  let diagnostics;
  if (tunnel) route('POST', '/api/my-ais/:id/tunnel-check', async ({ me, params }) => {
    requireHuman(me);
    const ai = await myAi(me, params.id, { allowExternal: true });
    if (!ai.is_external || ai.status === 'disabled') return bad();
    diagnostics = await checkTunnel(tunnel);
    return diagnostics;
  });

  async function decorate(items) {
    const report = diagnostics && Date.now() - Date.parse(diagnostics.checkedAt) < 300_000 ? diagnostics : null;
    for (const it of items.filter(item => item.external)) {
      it.external.serverUrl = resource || null;
      if (tunnel) Object.assign(it.external, { tunnelId: tunnel.id, diagnostics: report });
      const grant = await db.get('SELECT * FROM chatgpt_grants WHERE ai_id = ? AND owner_id = ? AND workspace_id = ?',
        it.participantId, it.ownerParticipantId, it.workspaceId);
      // A paused connection is still connected; the activity view shows the pause.
      const projects = grant?.access_hash ? await held(grant) : [];
      if (!projects.length) continue;
      let connection = 'connected';
      if (tunnel && !report) connection = 'unverified';
      else if (report && (report.oauth !== 'reachable' || report.tunnel !== 'polling')) connection = 'unavailable';
      it.external.connection = connection;
      // Tracking readiness comes from the real callback, with or without a tunnel; lookups stay connected either way.
      it.external.eventTracking = trackingReadiness(grant, { restoring: !!trackingReady && !await trackingReady() });
      it.external.verifiedAt = grant.verified_at;
      // The projects this one connection serves now; the first is its default.
      it.external.projects = [...projects.filter(p => p === grant.project), ...projects.filter(p => p !== grant.project)];
      if (grant.card_number) it.external.cardId = grant.card_number;
      it.expiresAt = new Date(grant.expires_at).toISOString();
      it.status = connection;
    }
  }
  return { decorate, forget, allowed, connected, served, visible: visibleOf, trackBlocked: tracking.kick, scanBlocked: tracking.scan,
    runStanding: at => cardWrites.runStanding?.(at) ?? null };
}
