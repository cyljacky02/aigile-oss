import { recordSecretaryActivity, secretaryRunning } from './secretary-activity.js';

// Delegation narrows project membership. It never grants a human role, approval,
// a credential or permission to send data outside the workspace.
const Observer = ['read', 'summary', 'monitor'];
const Assistant = [...Observer, 'card.create', 'comment', 'suggest'];
const Coordinator = [...Assistant, 'dispatch.plan', 'remind', 'coordinate'];
// resource.plan: reassigning work between members, a management decision.
const management = ['project.plan', 'workflow.plan', 'team.plan', 'resource.plan'];
const Manager = [...Coordinator, ...management];
const presets = { Observer, Assistant, Coordinator, Manager };
const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ids = raw => typeof raw === 'string' ? raw.split(',').filter(Boolean) : [];
function setting(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}
function scopeOf(grant) {
  if (!record(grant) || typeof grant.preset !== 'string') return null;
  const { preset, actions } = grant;
  if (preset === 'Custom') {
    if (!Array.isArray(actions) || actions.some(a => !Manager.includes(a))) return null;
    return { preset, actions: [...new Set(actions)] };
  }
  return Object.hasOwn(presets, preset) ? { preset } : null;
}

export function initialSecretaryGrant(ownerId, workspaceId, projects) {
  return { ownerId, workspaceId, preset: 'Assistant', projects, overrides: {}, includeFuture: false };
}

// Enrol explicitly opted-in agents in the same transaction that creates the
// project. Later changes to a member list cannot widen a snapshot delegation.
// chosen: agents whose owner chose, in an approved plan, to delegate this new project.
export async function enrollSecretaries(db, workspaceId, project, owners, at, chosen = new Set()) {
  const agents = await db.all(`SELECT ai.id, ai.owner_id, ai.projects, g.value FROM participants ai
    JOIN app_settings g ON g.key = 'grants:' || ai.id
    WHERE ai.is_external = 1 AND ai.workspace_id = ? AND ai.status IN ('active', 'disconnected')`, workspaceId);
  const changes = [];
  for (const agent of agents) {
    if (!owners.has(agent.owner_id)) continue;
    const grant = setting(agent.value);
    if (!grant || (grant.includeFuture !== true && !chosen.has(agent.id)) || grant.ownerId !== agent.owner_id || grant.workspaceId !== workspaceId || !Array.isArray(grant.projects)) continue;
    grant.projects.push(project);
    // Compare the grant to avoid overwriting a concurrent change or revocation.
    changes.push(['UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', [JSON.stringify(grant), 'grants:' + agent.id, agent.value]],
      [`UPDATE participants SET projects = ?, updated_at = ? WHERE id = ? AND projects = ?
        AND EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)`,
      [[...ids(agent.projects), project].join(','), at, agent.id, agent.projects, 'grants:' + agent.id, JSON.stringify(grant)]]);
  }
  return changes;
}

async function snapshot(db, { agentId, ownerId, workspaceId, project }) {
  const agent = await db.get(`SELECT ai.name, ai.projects, ai.status, h.projects AS owner_projects, g.value AS delegation,
      (SELECT value FROM app_settings WHERE key = 'read_only') AS viewers,
      (SELECT value FROM app_settings WHERE key = 'project_leaders') AS leaders,
      h.is_admin AS owner_admin, h.platform_role, w.create_projects, w.secretary_enabled,
      (SELECT role FROM workspace_members m WHERE m.workspace_id = w.id AND m.participant_id = h.id) AS member_role
    FROM participants ai JOIN participants h ON h.id = ai.owner_id
    JOIN workspaces w ON w.id = ai.workspace_id
    LEFT JOIN app_settings g ON g.key = 'grants:' || ai.id
    WHERE ai.id = ? AND ai.kind = 'ai' AND ai.is_external = 1 AND ai.workspace_id = ?
      AND h.id = ? AND h.kind = 'human' AND h.status = 'active'
      AND ((w.id = 'default' AND h.workspace_id = w.id AND h.workspace_removed_at IS NULL)
        OR (w.id <> 'default' AND EXISTS (SELECT 1 FROM workspace_members m
          WHERE m.workspace_id = w.id AND m.participant_id = h.id AND m.role IN ('admin','member'))))`,
    agentId, workspaceId, ownerId);
  if (!agent) return null;
  const mine = new Set(ids(agent.owner_projects));
  const projects = (await db.all(`SELECT ${project ? 'id' : 'id, name'} FROM projects WHERE workspace_id = ? AND archived = 0
    AND deleted_at IS NULL ${project ? 'AND id = ?' : 'ORDER BY created_at, id'}`, workspaceId, ...(project ? [project] : [])))
    .filter(p => mine.has(p.id));
  const grant = setting(agent.delegation);
  const viewers = setting(agent.viewers ?? '{}');
  const leaders = setting(agent.leaders ?? '{}');
  const admin = workspaceId === 'default' ? agent.owner_admin === 1 || agent.platform_role === 'admin' : agent.member_role === 'admin';
  const valid = grant?.ownerId === ownerId && grant.workspaceId === workspaceId && Array.isArray(grant.projects)
    && scopeOf(grant) && record(grant.overrides) && record(viewers) && record(leaders);
  const delegated = new Set(valid ? grant.projects : []), member = new Set(ids(agent.projects));
  const selected = projects.map(p => p.id).filter(id => delegated.has(id) && member.has(id));
  const effective = {};
  for (const id of selected) {
    const scope = scopeOf(Object.hasOwn(grant.overrides, id) ? grant.overrides[id] : grant);
    const ro = Object.hasOwn(viewers, id) ? viewers[id] : [];
    const manager = admin || (Array.isArray(leaders[id]) && leaders[id].includes(ownerId));
    effective[id] = [];
    if (!scope || agent.secretary_enabled !== 1 || !['active', 'disconnected'].includes(agent.status) || !Array.isArray(ro)) continue;
    effective[id] = (scope.actions ?? presets[scope.preset]).filter(action => {
      if (ro.includes(ownerId)) return Observer.includes(action);
      if (action === 'project.plan') return admin || ['members', 'approval'].includes(agent.create_projects);
      return !management.includes(action) || manager;
    });
  }
  return { agent, grant: valid ? grant : null, selected, projects, effective };
}

// Pass only server-authenticated identities. Recheck at execution; do not cache
// a settings preview. Callers still enforce resource ACLs and external consent.
async function decision(db, { agentId, ownerId, workspaceId, project, action, workId }, running = true) {
  if (![agentId, ownerId, workspaceId, project, action].every(v => typeof v === 'string' && v)) return { allowed: false };
  const state = await snapshot(db, { agentId, ownerId, workspaceId, project });
  if (!state || !Object.hasOwn(state.effective, project)) return { allowed: false };
  const basisId = scopeOf(state.grant.overrides[project] ?? state.grant)?.preset;
  const allowed = state.effective[project].includes(action)
    && (!running || await secretaryRunning(db, { workspaceId, agentId, ownerId, project, workId }));
  return { allowed, basisId };
}

export async function canSecretary(db, request) {
  return (await decision(db, request)).allowed;
}

// The rights alone, ignoring the owner's pause switch: a pause defers work, a lost right ends it.
export async function secretaryHasRight(db, request) {
  return (await decision(db, request, false)).allowed;
}

/**
 * What the global delegation would allow in a project the owner is about to create
 * and lead, before it exists. Only for previews: once the project exists every step
 * asks canSecretary for it, with the owner's actual role there.
 */
export async function plannedProjectActions(db, { agentId, ownerId, workspaceId }) {
  if (![agentId, ownerId, workspaceId].every(v => typeof v === 'string' && v)) return [];
  const state = await snapshot(db, { agentId, ownerId, workspaceId });
  const scope = state?.grant && scopeOf(state.grant);
  if (!scope || state.agent.secretary_enabled !== 1 || !['active', 'disconnected'].includes(state.agent.status)) return [];
  if (!await secretaryRunning(db, { agentId, ownerId, workspaceId })) return [];
  return [...(scope.actions ?? presets[scope.preset])];
}

export function registerSecretary({ db, route, requireHuman, requireAdmin, myAi, workspaceOf, readJson, invalid, ApiError, cardGuard, cardsApi,
  assertNameFree, invalidatePeople, nowIso, endStanding, auditEvent, accessChanged }) {
  const url = '/api/my-ais/:id/secretary';
  const denied = () => new ApiError(403, 'SECRETARY_FORBIDDEN', '祕書沒有此操作權限');
  const policyUrl = '/api/workspace/secretary-policy';
  route('GET', policyUrl, async ({ me }) => {
    requireHuman(me);
    const row = await db.get('SELECT secretary_enabled FROM workspaces WHERE id = ?', workspaceOf(me));
    return { enabled: row?.secretary_enabled === 1 };
  });
  route('PUT', policyUrl, async ({ me, ctx, req }) => {
    requireHuman(me);
    await requireAdmin(ctx, me, '管理祕書權限');
    const enabled = (await readJson(req))?.enabled;
    if (typeof enabled !== 'boolean') throw invalid('祕書委託設定錯誤');
    const workspaceId = workspaceOf(me), at = nowIso();
    const before = (await db.get('SELECT secretary_enabled FROM workspaces WHERE id = ?', workspaceId))?.secretary_enabled === 1;
    await db.batch([
      ['UPDATE workspaces SET secretary_enabled = ?, revision = revision + 1 WHERE id = ?', [enabled ? 1 : 0, workspaceId]],
      ...(!enabled ? endStanding({ workspaceId, disconnect: true }, at) : []),
      auditEvent(me, 'secretary.policy', workspaceId, null, { before, enabled }, at),
    ]);
    if (!enabled) await accessChanged(workspaceId, at);
    return { enabled };
  });
  async function owned({ me, params }) {
    requireHuman(me);
    const agent = await myAi(me, params.id, { allowExternal: true });
    if (!agent.is_external) throw denied();
    return { agentId: agent.id, ownerId: me.id, workspaceId: workspaceOf(me) };
  }
  async function view(identity) {
    const state = await snapshot(db, identity);
    if (!state) throw denied();
    const { grant, projects, selected, effective } = state;
    return { ...(scopeOf(grant) ?? { preset: 'Assistant' }), projects: selected, available: projects, effective, enabled: state.agent.secretary_enabled === 1,
      includeFuture: grant?.includeFuture === true,
      overrides: Object.fromEntries(Object.entries(grant?.overrides ?? {}).filter(([id]) => selected.includes(id))) };
  }
  route('GET', url, async args => view(await owned(args)));
  async function saveDelegation(args, revoke = false) {
    const identity = await owned(args);
    const body = revoke ? { projects: [], preset: 'Assistant' } : await readJson(args.req);
    const state = await snapshot(db, identity);
    if (!state) throw denied();
    const available = state.projects.map(p => p.id);
    const scope = scopeOf(body);
    if (!scope || (body.projects !== 'all' && !Array.isArray(body.projects)) || !record(body.overrides ?? {})
      || (body.includeFuture !== undefined && typeof body.includeFuture !== 'boolean')) throw invalid('祕書委託設定錯誤');
    const projects = body.projects === 'all' ? available : [...new Set(body.projects)];
    if (projects.some(id => !available.includes(id))) throw denied();
    const overrides = {};
    for (const [id, override] of Object.entries(body.overrides ?? {})) {
      if (!projects.includes(id) || !scopeOf(override)) throw invalid('祕書委託設定錯誤');
      overrides[id] = scopeOf(override);
    }
    const { agentId, ownerId, workspaceId } = identity;
    if (projects.length) await assertNameFree(state.agent.name, { exceptId: agentId, projects });
    const grant = { ownerId, workspaceId, ...scope, projects, overrides, includeFuture: body.includeFuture === true };
    const event = { ...identity, action: revoke ? 'revoke' : 'delegate', executorId: ownerId, source: 'interactive',
      basis: 'owner', result: 'allowed', before: { preset: state.grant?.preset, enabled: !!state.selected.length },
      after: { preset: grant.preset, enabled: !!projects.length } };
    const ended = [], at = nowIso();
    // One connection serves every delegated project. Narrowing one project marks it
    // lost for the connection, so it stays stopped there until the owner consents
    // again, while the others keep working. The connection ends when no project is left to read.
    const actionsOf = project => (overrides[project] ?? scope).actions ?? presets[(overrides[project] ?? scope).preset];
    if (!projects.some(project => actionsOf(project).includes("read"))) ended.push(["DELETE FROM chatgpt_grants WHERE ai_id = ?", [agentId]]);
    for (const project of state.selected) {
      const actions = actionsOf(project);
      if (!projects.includes(project) || !actions.includes("read")
        || (state.effective[project].includes("monitor") && !actions.includes("monitor"))) {
        ended.push([`INSERT INTO app_settings (key, value) SELECT 'chatgpt-lost:' || code_hash || ':' || ?, '1' FROM chatgpt_grants
          WHERE ai_id = ? AND code_hash IS NOT NULL ON CONFLICT(key) DO NOTHING`, [project, agentId]]);
      }
      if (!projects.includes(project) || !actions.includes("dispatch.plan")
        || ["suggest", "card.create"].some(a => state.effective[project].includes(a) && !actions.includes(a))) {
        ended.push(...endStanding({ agentId, project }, at));
      }
    }
    await recordSecretaryActivity(db, event, [
      ...ended,
      ['UPDATE participants SET projects = ?, updated_at = ?, version = version + 1 WHERE id = ? AND owner_id = ? AND workspace_id = ? AND is_external = 1',
        [projects.join(','), nowIso(), agentId, ownerId, workspaceId]],
      ['INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ['grants:' + agentId, JSON.stringify(grant)]],
      [`UPDATE secretary_work SET state = 'stopped', updated_at = ? WHERE agent_id = ? AND owner_id = ? AND workspace_id = ?
        AND project IS NOT NULL AND project NOT IN (SELECT value FROM json_each(?)) AND state NOT IN ('completed','stopped')`,
      [nowIso(), agentId, ownerId, workspaceId, JSON.stringify(projects)]],
    ]);
    invalidatePeople();
    await accessChanged(workspaceId, at);
    return view(identity);
  }
  route('PUT', url, args => saveDelegation(args));
  route('POST', url + '/activity/revoke', args => saveDelegation(args, true));
  // Only the owner may run these board actions. No local AI token or external
  // connection is created, and the board still sees the AI as the author.
  async function board(args, action) {
    const identity = await owned(args);
    const body = action === 'read' ? { project: args.url.searchParams.get('project') } : await readJson(args.req.clone());
    // Do not persist arbitrary client strings as project identifiers, even on refusal.
    const project = ids(args.me.projects).includes(body?.project) && (await db.get('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', body.project, identity.workspaceId))?.id;
    const event = { ...identity, action, project: project || null, source: 'interactive' };
    const agent = await myAi(args.me, identity.agentId, { allowExternal: true });
    let response;
    try {
      const permission = await decision(db, event);
      event.basisId = permission.basisId;
      if (!permission.allowed || !record(body) || Object.keys(body).some(k => !['project', 'title', 'requestId'].includes(k))) throw denied();
      if (action === 'read') {
        const query = new URL(args.url);
        query.searchParams.set('scope', 'project');
        const page = await cardsApi.listCards({ ctx: { ...args.ctx, viewer: agent }, me: agent, url: query });
        const items = page.items.map(({ cardId, title, status }) => ({ cardId, title, status }));
        response = { items, hasMore: page.hasMore, nextCursor: page.nextCursor };
      } else {
        await cardGuard('/api/cards', { me: agent, req: args.req });
        const result = await cardsApi.createCard({ ...args.ctx, viewer: agent }, agent, body);
        response = { __status: result.__status, cardId: result.cardId, project: result.project, duplicate: result.duplicate };
      }
    } catch (err) {
      await recordSecretaryActivity(db, { ...event, result: err.status === 403 ? 'refused' : 'failed' });
      throw err;
    }
    await recordSecretaryActivity(db, { ...event, result: response.duplicate ? 'duplicate' : 'allowed', after: { cardId: response.cardId } });
    return response;
  }
  route('GET', url + '/cards', args => board(args, 'read'));
  route('POST', url + '/cards', args => board(args, 'card.create'));
  return { url, owned, view, denied };
}
