import { NOTE } from './cards.js';
import { chatGPTMcp } from './chatgpt-mcp.js';
import { checkTunnel } from './chatgpt-tunnel.js';
import { canSecretary } from './secretary-authz.js';
import { filterExternalSharing } from './external-sharing.js';
import { registerTestEvents, trackingReadiness } from './chatgpt-events.js';
import { summaryAccess, projectSummary, SummaryCursorError } from './project-summary.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { chatGPTProposals } from './chatgpt-proposals.js';
import { registerBlockedTracking, surfaceHint } from './secretary-tracking.js';
import { projectPanel } from './chatgpt-panel.js';
import { chatGPTProjects } from './chatgpt-projects.js';
import { chatGPTTeam } from './chatgpt-team.js';
import { chatGPTWorkflows } from './chatgpt-workflows.js';
import { chatGPTBuild } from './chatgpt-build.js';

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

// A deployment's issuer is configuration, never a caller-supplied Host header.
export function registerChatGPT({ route, appUrl, tunnel, json, db, readJson, requireHuman, myAi, projectsOf, summarySources, summaryMaxPages, ruleOperations,
  eventFetch, encrypt, decrypt,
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
    actAs: (actor, method, path, body) => actAs(actor, issuer || 'http://aigile.invalid', method, path, body) });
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
  route('POST', MCP, async ({ req, base }) => {
    if (!issuer) return unavailable();
    const bearer = /^Bearer ([\w-]{43})$/i.exec(req.headers.get('authorization') || '');
    if (!bearer) return challenge();
    const hash = await tokenKey(bearer[1]);
    const grant = await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ?', hash);
    if (!grant || grant.access_until <= Date.now()) return challenge();
    limit(grant.ai_id);
    if (!await allowed(grant)) return challenge();
    const readCard = async () => {
      const at = new Date().toISOString();
      const [changed] = await db.batch([
        ['UPDATE chatgpt_grants SET verified_at = ? WHERE access_hash = ? AND access_until > ? AND expires_at > ?', [at, hash, Date.now(), Date.now()]],
        record(grant, 'read', 'ok'),
      ]);
      return changed ? sharedNumber(grant) : null;
    };
    // The summary rides on cards.read; the secretary delegation and sharing settings decide per project.
    const access = grant.scope.split(' ').includes('cards.read') && await summaryAccess(db, grant);
    const readSummary = access && (async cursor => {
      const agent = await db.get('SELECT * FROM participants WHERE id = ?', grant.ai_id);
      let data;
      try {
        data = await projectSummary({ db, grant, agent, pubNo, access, cursor, maxPages: summaryMaxPages, ...summarySources });
      } catch (error) {
        if (error instanceof SummaryCursorError) return { invalid: true };
        if (error instanceof ApiError) return null;
        throw error;
      }
      // Recheck after reading: a revocation during the read must not release the result.
      const current = await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ? AND access_until > ?', hash, Date.now());
      const released = await allowed(current) && !!await summaryAccess(db, current);
      // A tool call does not say whether a person or a background run asked for it.
      await recordSecretaryActivity(db, { workspaceId: grant.workspace_id, ownerId: grant.owner_id, agentId: grant.ai_id,
        project: grant.project, action: 'summary', result: released ? 'allowed' : 'refused', basis: 'consent', source: 'unknown' });
      return released ? { data } : null;
    });
    const msg = await readJson(req, 256 * 1024);
    const events = grant.scope.split(' ').includes('events.subscribe') && testEvents;
    if (!events && typeof msg?.method === 'string' && msg.method.startsWith('events/')) {
      return json(403, { error: 'insufficient_scope' }, { 'WWW-Authenticate': 'Bearer error="insufficient_scope", scope="events.subscribe"' });
    }
    // Writes need the write scope, the current delegation and the owner's decision in Aigile.
    const writers = grant.scope.split(' ').includes('cards.write')
      ? [proposals(grant), projectPlans(grant), ...(teamPlans ? [teamPlans(grant)] : []), ...(buildPlans ? [buildPlans(grant)] : [])] : [];
    const writer = name => writers.find(w => w.tools.some(tool => tool.name === name));
    const proposing = writers.length ? { tools: writers.flatMap(w => w.tools), call: (name, args) => writer(name).call(name, args) } : null;
    // Cross-project reads ride on cards.read; sharing them back into Aigile needs cards.write.
    const cross = crossOperations(grant, base, async () =>
      allowed(await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ? AND access_until > ?', hash, Date.now())));
    // Workflow reads ride on cards.read; previews and plans need cards.write.
    const flows = await workflowTools(grant, { write: grant.scope.split(' ').includes('cards.write') });
    const improveTools = improvementOperations?.(grant, base, async () =>
      allowed(await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ? AND access_until > ?', hash, Date.now())));
    // A follow-up writes its approval plan directly; shares post through the board, which fences its own writes.
    const improve = improveTools && { ...improveTools, call: (name, args) => name === 'aigile_improvement_followup'
      ? withWorkspaceWrite(grant.workspace_id, () => improveTools.call(name, args)) : improveTools.call(name, args) };
    // Anomaly reads ride on cards.read; asking a member posts through the board and needs cards.write.
    const anomalyTools = anomalyOperations?.(grant, async () =>
      allowed(await db.get('SELECT * FROM chatgpt_grants WHERE access_hash = ? AND access_until > ?', hash, Date.now())));
    const anomalies = anomalyTools && { ...anomalyTools,
      call: (name, args) => withWorkspaceWrite(grant.workspace_id, () => anomalyTools.call(name, args)) };
    const writes = proposing ? cardWrites(grant) : null;
    const cards = writes && { names: writes.names, tools: writes.tools,
      call: (name, args) => withWorkspaceWrite(grant.workspace_id, () => writes.call(name, args)) };
    // Client hints label the execution surface in activity and read progress; they never authorize.
    const meta = msg?.params?._meta;
    const hints = { userAgent: req.headers.get('user-agent'), session: meta && typeof meta === 'object' ? meta['openai/session'] : undefined };
    const ruleTools = ruleOperations?.(grant, { surface: surfaceHint(hints.userAgent) });
    const rules = ruleTools && { ...ruleTools, call: (name, args) => withWorkspaceWrite(grant.workspace_id, () => ruleTools.call(name, args)) };
    // The panel reads through the summary, card and workflow tools above; it has no data path of its own.
    const panel = { issuer, call: args => projectPanel({ issuer, args, readSummary,
      context: cards && (() => cards.call('aigile_card_context', {})),
      tools: async () => [...(proposing ? proposing.tools.map(t => t.name) : []), ...(flows?.tools ?? []).map(t => t.name),
        ...(cards ? (await cards.tools()).map(t => t.name) : [])] }) };
    const out = await chatGPTMcp(msg, { events, tracking: events && tracking.forGrant(grant, hints), grant, readCard, readSummary, cross, rules, improve, anomalies, cards, panel, modern: req.headers.get('MCP-Protocol-Version') === '2026-07-28',
      workflows: { ...flows, call: (name, args) => withWorkspaceWrite(grant.workspace_id, () => flows.call(name, args)) },
      approvals: proposing && { tools: proposing.tools,
        call: (name, args) => withWorkspaceWrite(grant.workspace_id, () => proposing.call(name, args)) } });
    return out ? json(200, out) : new Response(null, { status: 202 });
  }, open);

  const bad = (error = 'invalid_request') => json(400, { error });
  const invalidGrant = () => bad('invalid_grant');
  const params = text => {
    const q = new URLSearchParams(text);
    if (new Set(q.keys()).size !== q.size) return {};
    return Object.fromEntries(q);
  };
  const record = (g, action, result, actor = g.ai_id) => audit({ id: actor, workspace_id: g.workspace_id },
    'chatgpt.' + action, g.ai_id, g.project, { owner: g.owner_id, result });
  const testEvents = registerTestEvents({ route, db, requireHuman, myAi, readJson, workspaceOf, json,
    eventFetch, encrypt, decrypt, tokenKey, audit, allowed });
  const tracking = registerBlockedTracking({ db, route, requireHuman, myAi, workspaceOf, tokenKey, encrypt, decrypt, eventFetch,
    audit, allowed, pubNo, ApiError, ready: trackingReady, withWorkspaceWrite });

  async function sharedNumber(g) {
    const [number] = await filterExternalSharing(db, {
      agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project: g.project,
      service: 'chatgpt', action: 'read',
    }, [{ categories: ['cards'], value: g.card_number }]);
    return number;
  }

  // Both principals must still be in the same live project. Never resolve a grant
  // by title, a reused project number or a client-supplied workspace header.
  async function allowed(g) {
    if (!g || g.resource !== resource || g.expires_at <= Date.now() || !g.scope.split(' ').includes('cards.read')) return false;
    if (!await canSecretary(db, { agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project: g.project, action: 'read' })) return false;
    const owner = await db.get("SELECT * FROM participants WHERE id = ? AND kind = 'human' AND status = 'active'", g.owner_id);
    if (!owner) return false;
    try {
      await checkActor(owner, g.provider);
      const me = await select(owner, g.workspace_id);
      const ai = await myAi(me, g.ai_id, { allowExternal: true });
      if (!ai.is_external || ai.status !== 'disconnected' || !projectsOf(me).includes(g.project) || !projectsOf(ai).includes(g.project)) return false;
    } catch (error) {
      if (error instanceof ApiError) return false;
      throw error;
    }
    const card = await db.get(`SELECT c.seq, c.project, c.proj_no FROM cards c JOIN projects p ON p.id = c.project
      WHERE c.uid = ? AND c.project = ? AND c.type <> ? AND c.created_by = ?
      AND p.workspace_id = ? AND p.deleted_at IS NULL AND p.archived = 0`, g.card_uid, g.project, NOTE, g.owner_id, g.workspace_id);
    return card && pubNo(card) === g.card_number && !!await sharedNumber(g);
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
    if (body.decision !== 'allow' || ![body.aiId, body.project, body.cardId].every(v => typeof v === 'string' && v)) return bad();
    const seq = await seqOfCardId(body.cardId);
    const card = Number.isSafeInteger(seq) && await db.get('SELECT uid FROM cards WHERE seq = ?', seq);
    const g = { ai_id: body.aiId, owner_id: me.id, workspace_id: workspaceOf(me), provider: me.loginProvider, project: body.project,
      card_uid: card?.uid, card_number: body.cardId, resource, scope: q.scope, expires_at: Date.now() + GRANT_MS };
    if (!card || !await allowed(g)) return json(403, { error: 'access_denied' });
    const code = newToken();
    await db.batch([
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
    if (!await allowed(g)) return invalidGrant();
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
      if (!grant?.access_hash || !await allowed(grant)) continue;
      let connection = 'connected';
      if (tunnel && !report) connection = 'unverified';
      else if (report && (report.oauth !== 'reachable' || report.tunnel !== 'polling')) connection = 'unavailable';
      it.external.connection = connection;
      // Tracking readiness comes from the real callback, with or without a tunnel; lookups stay connected either way.
      it.external.eventTracking = trackingReadiness(grant, { restoring: !!trackingReady && !await trackingReady() });
      it.external.verifiedAt = grant.verified_at;
      it.external.cardId = grant.card_number;
      it.expiresAt = new Date(grant.expires_at).toISOString();
      it.status = connection;
    }
  }
  return { decorate, forget, allowed, trackBlocked: tracking.kick, scanBlocked: tracking.scan,
    runStanding: at => cardWrites.runStanding?.(at) ?? null };
}
