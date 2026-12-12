// Delegation narrows project membership. It never grants a human role, approval,
// a credential or permission to send data outside the workspace.
const Observer = ['read', 'summary', 'monitor'];
const Assistant = [...Observer, 'card.create', 'comment', 'suggest'];
const presets = { Observer, Assistant };
const record = v => !!v && typeof v === 'object' && !Array.isArray(v);
const ids = raw => typeof raw === 'string' ? raw.split(',').filter(Boolean) : [];
const actions = grant => record(grant) && Object.hasOwn(presets, grant.preset) ? presets[grant.preset] : [];

export function initialSecretaryGrant(ownerId, workspaceId, projects) {
  return { ownerId, workspaceId, preset: 'Assistant', projects, overrides: {} };
}

async function snapshot(db, { agentId, ownerId, workspaceId }) {
  const agent = await db.get(`SELECT ai.*, h.projects AS owner_projects, g.value AS delegation,
      (SELECT value FROM app_settings WHERE key = 'read_only') AS viewers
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
  const projects = (await db.all(`SELECT id, name FROM projects WHERE workspace_id = ? AND archived = 0
    AND deleted_at IS NULL ORDER BY created_at, id`, workspaceId)).filter(p => mine.has(p.id));
  const grant = JSON.parse(agent.delegation ?? 'null');
  const viewers = JSON.parse(agent.viewers ?? '{}');
  const valid = grant?.ownerId === ownerId && grant.workspaceId === workspaceId && Array.isArray(grant.projects)
    && record(grant.overrides) && record(viewers);
  const selected = projects.map(p => p.id).filter(id => valid && grant.projects.includes(id) && ids(agent.projects).includes(id));
  const effective = {};
  for (const id of selected) {
    const scope = Object.hasOwn(grant.overrides, id) ? grant.overrides[id] : grant;
    const ro = Object.hasOwn(viewers, id) ? viewers[id] : [];
    effective[id] = ['active', 'disconnected'].includes(agent.status) && Array.isArray(ro)
      ? actions(scope).filter(action => !ro.includes(ownerId) || Observer.includes(action)) : [];
  }
  return { agent, grant: valid ? grant : null, selected, projects, effective };
}

// Pass only server-authenticated identities. Recheck at execution; do not cache
// a settings preview. Callers still enforce resource ACLs and external consent.
export async function canSecretary(db, { agentId, ownerId, workspaceId, project, action }) {
  if (![agentId, ownerId, workspaceId, project, action].every(v => typeof v === 'string' && v)) return false;
  const state = await snapshot(db, { agentId, ownerId, workspaceId });
  return state?.effective[project]?.includes?.(action) === true;
}

export function registerSecretary({ db, route, requireHuman, myAi, workspaceOf, readJson, invalid, ApiError, cardGuard, createCard }) {
  const url = '/api/my-ais/:id/secretary';
  const denied = () => new ApiError(403, 'SECRETARY_FORBIDDEN', '祕書沒有此操作權限');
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
    return { preset: grant?.preset ?? 'Assistant', projects: selected, available: projects, effective,
      overrides: Object.fromEntries(Object.entries(grant?.overrides ?? {}).filter(([id]) => selected.includes(id))) };
  }
  route('GET', url, async args => view(await owned(args)));
  route('PUT', url, async args => {
    const identity = await owned(args);
    const body = await readJson(args.req);
    const { available } = await view(identity);
    if (!actions(body).length || !Array.isArray(body.projects) || !record(body.overrides ?? {})) throw invalid('祕書委託設定錯誤');
    if (body.projects.some(id => !available.some(p => p.id === id))) throw denied();
    const overrides = {};
    for (const [id, scope] of Object.entries(body.overrides ?? {})) {
      if (!body.projects.includes(id) || !actions(scope).length) throw invalid('祕書委託設定錯誤');
      overrides[id] = { preset: scope.preset };
    }
    const grant = { ownerId: identity.ownerId, workspaceId: identity.workspaceId, preset: body.preset, projects: body.projects, overrides };
    await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'grants:' + identity.agentId, JSON.stringify(grant));
    return view(identity);
  });
  // An explicit owner-initiated board action. No local AI token or external
  // connection is created, and the board still sees the AI as the author.
  route('POST', url + '/cards', async args => {
    const identity = await owned(args);
    const body = await readJson(args.req.clone());
    if (!record(body) || Object.keys(body).some(k => !['project', 'title', 'requestId'].includes(k))) throw denied();
    const agent = await myAi(args.me, identity.agentId, { allowExternal: true });
    if (!await canSecretary(db, { ...identity, project: body.project, action: 'card.create' })) throw denied();
    await cardGuard('/api/cards', { me: agent, req: args.req });
    return createCard({ ...args.ctx, viewer: agent }, agent, body);
  });
}
