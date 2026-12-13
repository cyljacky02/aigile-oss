// Verified human approval for one secretary operation and one plan version.
//
// request → decide → resume. A plan is bound to its agent, owner, workspace,
// project, connection, action and an immutable payload per version. Only the
// owner's authenticated Aigile session can decide; a chat message, a client tool
// confirmation, a model argument or a login is never a decision. Every step calls
// the action's authorize() again with current rights. A failed check, a content
// change, an expiry or a new connection ends the old consent for good.
// execute() runs once per approved version and must be idempotent for the plan
// id, so crash recovery and concurrent resumes cannot repeat the change.
import { recordSecretaryActivity } from './secretary-activity.js';

const TTL_MS = 30 * 60_000;
const CLAIM_MS = 60_000;
const OPEN = ['pending', 'approved', 'executing'];
const DONE = ['completed', 'rejected', 'expired', 'invalidated'];
const now = () => new Date(Date.now()).toISOString();
const later = ms => new Date(Date.now() + ms).toISOString();

export function registerSecretaryApprovals({ db, route, requireHuman, workspaceOf, readJson, ApiError, appUrl }) {
  const kinds = new Map();
  let base = '';
  try { base = new URL(appUrl).origin; } catch { /* The review link stays relative. */ }
  const missing = () => new ApiError(404, 'NOT_FOUND', '找不到這項核准');
  const changed = () => new ApiError(409, 'APPROVAL_CHANGED', '核准已失效，請重新預覽。');
  // Activity history keeps references and bounded states only, never the proposed content.
  const outcomes = {
    request: ['allowed', 'pending'], approve: ['allowed', 'approved'], reject: ['refused', 'refused'], expire: ['refused', 'expired'],
    invalidate: ['refused', 'refused'], refuse: ['refused', 'unknown'], execute: ['allowed', 'approved'], fail: ['failed', 'approved'],
  };
  const record = (plan, actor, name, after, before = null, extra = {}) => {
    const [result, approval] = outcomes[name];
    const human = actor !== plan.agent_id;
    return recordSecretaryActivity(db, { workspaceId: plan.workspace_id, ownerId: plan.owner_id, agentId: plan.agent_id,
      executorId: actor, project: plan.project, action: name === 'execute' || name === 'fail' ? plan.action : 'approval.' + name,
      result, approval, basis: human || ['execute', 'fail'].includes(name) ? 'consent' : 'delegation',
      source: human ? 'interactive' : 'unknown', approvalId: plan.id, before, after: { version: plan.version, ...after }, ...extra });
  };
  const transition = async (plan, actor, name, state, set = '', args = [], from = OPEN, after = () => ({}), before = null, extra = {}) => {
    const { changes } = await db.run(`UPDATE secretary_approvals SET state = ?, updated_at = ?${set}
      WHERE id = ? AND version = ? AND state IN (${from.map(() => '?').join(',')})`, state, now(), ...args, plan.id, plan.version, ...from);
    if (changes) await record(plan, actor, name, after(state), before, extra);
    return changes > 0;
  };

  // Close a plan whose deadline passed. Terminal states never reopen.
  async function load(where, ...args) {
    const plan = await db.get(`SELECT * FROM secretary_approvals WHERE ${where}`, ...args);
    if (plan && ['pending', 'approved'].includes(plan.state) && plan.expires_at <= now()) {
      await transition(plan, plan.agent_id, 'expire', 'expired', '', [], ['pending', 'approved']);
      return load(where, ...args);
    }
    return plan;
  }
  const invalidate = async (plan, actor) => {
    await transition(plan, actor, 'invalidate', 'invalidated');
    return load('id = ?', plan.id);
  };
  const authorized = (plan, kind) => kind.authorize(plan).catch(error => {
    if (error instanceof ApiError) return false;
    throw error;
  });

  // What an agent may see: the plan it asked for, the Aigile locator and the receipt.
  function agentView(plan) {
    const out = { id: plan.id, version: plan.version, state: plan.state, action: plan.action, project: plan.project,
      change: JSON.parse(plan.payload), expiresAt: plan.expires_at };
    if (plan.state === 'pending') Object.assign(out, {
      reviewUrl: `${base}/secretary/approval?` + new URLSearchParams({ id: plan.id, version: plan.version }),
      next: 'This is not approved. Show this exact change to the owner, who must approve or reject it at reviewUrl in Aigile. Then resume with this id and version.',
    });
    if (plan.state === 'approved' || plan.state === 'executing') out.next = 'Resume with this id and version.';
    if (plan.state === 'completed') out.result = kinds.get(plan.action).result(JSON.parse(plan.receipt));
    if (plan.state === 'rejected') out.next = 'The owner rejected this change. Do not retry it.';
    if (plan.state === 'expired' || plan.state === 'invalidated') out.next = 'This consent can no longer be used. Preview the change again.';
    return out;
  }
  const failure = (error, next, plan) => ({ error, next, ...(plan ? { current: agentView(plan) } : {}) });

  /**
   * Record or revise a preview. identity: { workspaceId, project, ownerId, agentId } from the server.
   * The same requestId and payload return the same plan. A different payload needs the current
   * version and creates version + 1 with no consent. Re-previewing after an expiry, an invalidation
   * or a reconnect also creates a new version.
   */
  async function request(identity, { action, connection, requestId, payload, version }) {
    const kind = kinds.get(action);
    if (!kind || typeof requestId !== 'string' || !/^[\w-]{1,80}$/.test(requestId) || !connection) throw new TypeError('Invalid approval request');
    const content = JSON.stringify(payload);
    const key = ['agent_id = ? AND action = ? AND request_id = ?', identity.agentId, action, requestId];
    let plan = await load(...key);
    if (plan && (plan.owner_id !== identity.ownerId || plan.workspace_id !== identity.workspaceId || plan.project !== identity.project
      || (plan.state === 'completed' && plan.payload !== content))) return failure('REQUEST_ID_IN_USE', 'Use a new requestId for a different change.');
    const same = plan && plan.payload === content && plan.connection_id === connection;
    if ((same && !['expired', 'invalidated'].includes(plan.state)) || plan?.state === 'executing') return agentView(plan);
    if (plan && plan.payload !== content && version !== plan.version) {
      return failure('APPROVAL_CHANGED', 'Show the latest preview to the owner. Revise it only with its current version.', plan);
    }
    const draft = { workspace_id: identity.workspaceId, project: identity.project, owner_id: identity.ownerId,
      agent_id: identity.agentId, connection_id: connection, action, payload: content };
    if (!await authorized(draft, kind)) {
      await record(plan ?? draft, identity.agentId, 'refuse');
      return failure('ACCESS_DENIED', 'The owner or the secretary cannot make this change now.');
    }
    const at = now(), expires = later(TTL_MS);
    if (!plan) {
      await db.run(`INSERT INTO secretary_approvals (id, workspace_id, project, owner_id, agent_id, connection_id, request_id, action,
        payload, version, state, expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,'pending',?,?,?)
        ON CONFLICT(agent_id, action, request_id) DO NOTHING`, crypto.randomUUID(), identity.workspaceId, identity.project,
      identity.ownerId, identity.agentId, connection, requestId, action, content, expires, at, at);
    } else {
      await db.run(`UPDATE secretary_approvals SET payload = ?, connection_id = ?, version = version + 1, state = 'pending',
        expires_at = ?, decided_by = NULL, decided_at = NULL, updated_at = ? WHERE id = ? AND version = ? AND state <> 'executing'`,
      content, connection, expires, at, plan.id, plan.version);
    }
    plan = await load(...key);
    if (plan.payload !== content || plan.state !== 'pending') return failure('APPROVAL_CHANGED', 'Preview the change again.', plan);
    await record(plan, identity.agentId, 'request');
    return agentView(plan);
  }

  /** Continue the same plan. Executes at most once and only after the owner's recorded approval. */
  async function resume(identity, { connection, id, version }) {
    const plan = await load('id = ? AND agent_id = ? AND owner_id = ? AND workspace_id = ?', id, identity.agentId, identity.ownerId, identity.workspaceId);
    if (!plan || plan.version !== version || plan.connection_id !== connection) {
      return failure('APPROVAL_CHANGED', 'This version is not the current plan. Preview the change again.');
    }
    const kind = kinds.get(plan.action);
    if (DONE.includes(plan.state)) return agentView(plan);
    if (!await authorized(plan, kind)) return agentView(await invalidate(plan, identity.agentId));
    if (plan.state === 'pending') return agentView(plan);
    const at = now();
    const { changes } = await db.run(`UPDATE secretary_approvals SET state = 'executing', updated_at = ? WHERE id = ? AND version = ?
      AND ((state = 'approved' AND expires_at > ?) OR (state = 'executing' AND updated_at <= ?))`,
    at, plan.id, plan.version, at, new Date(Date.now() - CLAIM_MS).toISOString());
    if (!changes) return agentView(await load('id = ?', plan.id));
    let receipt;
    try {
      receipt = await kind.execute(plan);
    } catch (error) {
      if (error instanceof ApiError) return agentView(await invalidate(plan, identity.agentId));
      await record(plan, identity.agentId, 'fail');
      throw error;
    }
    await transition(plan, identity.agentId, 'execute', 'completed', ', receipt = ?', [JSON.stringify(receipt)], ['executing'],
      () => kind.result(receipt), kind.before?.(plan) ?? null);
    return agentView(await load('id = ?', plan.id));
  }

  // The link only locates a plan. Opening it shows the saved preview to its owner;
  // only this authenticated POST with the exact version records a decision.
  async function owned({ me, params }) {
    requireHuman(me);
    const plan = await load('id = ? AND owner_id = ? AND workspace_id = ?', params.id, me.id, workspaceOf(me));
    if (!plan) throw missing();
    return plan;
  }
  async function humanView(plan) {
    const agent = await db.get('SELECT name FROM participants WHERE id = ?', plan.agent_id);
    const project = await db.get('SELECT name FROM projects WHERE id = ?', plan.project);
    return { id: plan.id, version: plan.version, state: plan.state, action: plan.action, agent: agent?.name ?? '',
      project: plan.project, projectName: project?.name ?? plan.project, change: JSON.parse(plan.payload),
      expiresAt: plan.expires_at, decidedAt: plan.decided_at,
      ...(plan.state === 'completed' ? { result: kinds.get(plan.action).result(JSON.parse(plan.receipt)) } : {}) };
  }
  const path = '/api/secretary/approvals/:id';
  route('GET', path, async args => humanView(await owned(args)));
  route('POST', path, async args => {
    const plan = await owned(args);
    const body = await readJson(args.req, 4096);
    if (!body || typeof body !== 'object' || Object.keys(body).some(k => !['version', 'decision'].includes(k))
      || !['approve', 'reject'].includes(body.decision) || !Number.isSafeInteger(body.version)) {
      throw new ApiError(400, 'INVALID_REQUEST', '請選擇核准或拒絕');
    }
    if (plan.state !== 'pending' || plan.version !== body.version) throw changed();
    if (body.decision === 'approve' && !await authorized(plan, kinds.get(plan.action))) {
      await invalidate(plan, args.me.id);
      throw new ApiError(403, 'SECRETARY_FORBIDDEN', '祕書或你目前沒有此操作權限，核准已失效。');
    }
    const state = body.decision === 'approve' ? 'approved' : 'rejected';
    const at = now();
    const { changes } = await db.run(`UPDATE secretary_approvals SET state = ?, decided_by = ?, decided_at = ?, updated_at = ?
      WHERE id = ? AND version = ? AND state = 'pending' AND expires_at > ?`, state, args.me.id, at, at, plan.id, plan.version, at);
    if (!changes) throw changed();
    await record(plan, args.me.id, body.decision);
    return humanView(await load('id = ?', plan.id));
  });

  /**
   * define({ action, authorize(plan) → boolean, execute(plan) → receipt, result(receipt) → agent-safe object,
   *   before?(plan) → audited state before execution, categories?: external sharing categories of the plan,
   *   sources?(payload) → other projects whose data the stored plan carries,
   *   receiptSources?(receipt, plan) → projects the run created or wrote into, named by its receipt (may be async),
   *   payload sources and receipt sources stay part of the plan whatever happens to those projects later,
   *   authored?(payload) → strings in the stored plan that the agent itself wrote, never data rendered by Aigile })
   * authorize must recheck the owner's, the agent's and the connection's current rights.
   */
  const define = kind => { kinds.set(kind.action, kind); };
  const categories = action => kinds.get(action)?.categories ?? ['projects', 'cards'];

  /**
   * Recheck every open plan of a workspace right after a right was cut, so a plan that
   * fails now ends for good and a later restore of the right cannot revive it. A plan
   * that is executing finishes or fails on its own.
   */
  async function revalidate(workspaceId) {
    const open = await db.all(`SELECT * FROM secretary_approvals WHERE workspace_id = ? AND state IN ('pending', 'approved')
      ORDER BY created_at, id`, workspaceId);
    let ended = 0;
    for (const row of open) {
      const plan = await load('id = ?', row.id);
      const kind = kinds.get(plan?.action);
      if (!kind || !['pending', 'approved'].includes(plan.state) || await authorized(plan, kind)) continue;
      if (await transition(plan, plan.agent_id, 'invalidate', 'invalidated', '', [], ['pending', 'approved'], () => ({}), null,
        { source: 'background', reason: 'access_lost' })) ended++;
    }
    return ended;
  }
  // What a stored plan refers to, for a connection deciding whether it may show it:
  // every project whose data it carries, and the strings the agent itself wrote into it.
  async function scope(plan) {
    const read = text => { try { return JSON.parse(text); } catch { return null; } };
    return scopeOf(plan.action, read(plan.payload), plan.receipt ? read(plan.receipt) : null, plan.project, plan);
  }
  // The same for a plan shown without its stored row: an action with its change, and its receipt if any.
  async function scopeOf(action, payload, receipt, project, plan = null) {
    const kind = kinds.get(action);
    const strings = list => (Array.isArray(list) ? list : []).filter(v => typeof v === 'string' && v);
    return { projects: [...(project ? [project] : []), ...strings(payload && await kind?.sources?.(payload, plan)),
      ...strings(receipt && await kind?.receiptSources?.(receipt, plan))], authored: strings(payload && kind?.authored?.(payload)) };
  }
  return { define, request, resume, categories, revalidate, scope, scopeOf };
}
