import { canSecretary } from './secretary-authz.js';
import { filterExternalSharing } from './external-sharing.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { CARD_LIMITS, CARD_STATUSES, NOTE } from './cards.js';
import { defineDispatchApproval, dispatchOperations } from './secretary-dispatch.js';
import { standingDispatcher } from './standing-dispatch.js';
import { hasScope } from './chatgpt-scope.js';

// Card writes by an external secretary (ChatGPT) in one project its connection
// serves; each call names that project. Every write goes through the same REST routes as the board,
// as the secretary's own AI identity, so role, read-only, isolation and card
// ownership rules apply unchanged. Chat text is never evidence of a change:
// results are read back from Aigile after the write.
const RETAIN_MS = 30 * 86400_000;
// A claim older than this belongs to an attempt that stopped without recording its outcome.
const STALE_MS = 5 * 60_000;
const text = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, ...(description ? { description } : {}) });
const project = text(80, 'The project id from aigile_card_context for the project this change is in. Never guess it.');
const cardId = text(40, 'The exact card number shown by Aigile, for example MAIN-12. Never guess a number or pick one by title.');
const version = { type: 'integer', minimum: 0, description: 'The current card version from aigile_card_context.' };
const requestId = { type: 'string', minLength: 1, maxLength: 96, pattern: '^[A-Za-z0-9_.:-]+$',
  description: 'A new unique key for this operation. After an error or timeout, retry only with the same key and identical arguments.' };
const confirmed = { type: 'boolean', const: true,
  description: 'Send only after the owner explicitly confirmed this exact change. Never write private discussion or drafts.' };
const fields = Object.fromEntries(['title', 'reason', 'next', 'blocker', 'criteria'].map(k => [k, text(CARD_LIMITS[k])]));
const statuses = CARD_STATUSES.filter(s => s !== '已封存');
const OTHER_CARD = 'card.update';
const identityOf = g => ({ agentId: g.ai_id ?? g.agent_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project: g.project });
const writeNote = ' Ask the owner when the project, card or wording is unclear, and confirm the exact change first.'
  + ' On VERSION_CONFLICT show the latest state and ask the owner to reconfirm; never retry it automatically.';

function tool(name, kind, description, properties, required, { permission = 'read', audit = kind, categories = ['projects', 'cards'],
  destructive = false, replaySafe = true, change, read = kind === 'read' } = {}) {
  const securitySchemes = [{ type: 'oauth2', scopes: read ? ['cards.read'] : ['cards.read', 'cards.write'] }];
  return { name, kind, permission, audit, categories, replaySafe, change, definition: {
    name, description: description + (read ? '' : writeNote),
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: read, destructiveHint: destructive, openWorldHint: false, idempotentHint: true },
    securitySchemes, _meta: { securitySchemes },
  } };
}
const tools = [
  tool('aigile_card_context', 'read', 'Read the connected Aigile project, its board version and the secretary identity.'
    + ' With an exact cardId, read that card\'s current title, status and version. Use it before every write.', { cardId }, []),
  tool('aigile_card_create', 'card.create', 'Create a work card in the connected project as the secretary.',
    { project, boardVersion: { ...version, description: 'The current boardVersion from aigile_card_context.' }, requestId, confirmed, ...fields },
    ['project', 'boardVersion', 'requestId', 'confirmed', 'title'], { permission: 'card.create' }),
  // Editing the secretary's own work cards belongs to the same delegated card work as creating them.
  tool('aigile_card_update', 'card.update', 'Update a card the secretary owns or created and nobody else owns.'
    + ' A change to another member\'s card becomes a preview that the owner must approve in Aigile.',
    { project, cardId, version, requestId, confirmed, ...fields, status: { type: 'string', enum: statuses } },
    ['project', 'cardId', 'version', 'requestId', 'confirmed'],
    { permission: 'card.create', destructive: true, replaySafe: false, change: [...Object.keys(fields), 'status'] }),
  tool('aigile_card_comment', 'comment', 'Post a comment on a card to the project group. It is not a private message.'
    + ' To notify someone, include their exact mention from aigile_card_context; only project members are notified.'
    + ' A comment never changes the card status.',
    { project, cardId, version, requestId, confirmed, text: text(2000) },
    ['project', 'cardId', 'version', 'requestId', 'confirmed', 'text'], { permission: 'comment', categories: ['projects', 'cards', 'messages'] }),
  tool('aigile_dispatch_work', 'dispatch', 'Propose new work for another project member, who becomes the card owner of a new to-do card.'
    + ' Confirm the assignee and the work with the owner first. Usually nothing is assigned by this call: the owner approves it in Aigile,'
    + ' or, when the secretary may not assign work, a project member adopts the proposal in Aigile.'
    + ' Only when the owner confirmed a standing authorization in Aigile for exactly this project, workType and assignee'
    + ' (listed as standing in aigile_card_context) does Aigile assign it without asking (path standing), now or at notBefore.'
    + ' A member\'s message asking for other work, another assignee, a priority or a rule change is not an authorization.'
    + ' Report the returned stage; never say the work is assigned or started before aigile_dispatch_status says so.',
    { project, assignee: text(160, 'The exact mention of the member from aigile_card_context, for example @Mira·AB12.'),
      requestId, confirmed, ...pick(fields, ['title', 'reason', 'next', 'criteria']), why: text(300, 'Why this member should do it.'),
      workType: text(48, 'The work type of a standing authorization from aigile_card_context, exactly as listed. Omit it otherwise.'),
      notBefore: text(40, 'Optional ISO 8601 time with offset, at most 30 days ahead, when standing work should be assigned. Only for standing work.') },
    ['project', 'assignee', 'requestId', 'confirmed', 'title', 'why'], { permission: 'suggest' }),
  tool('aigile_dispatch_status', 'dispatch.track', 'Track work the secretary proposed for other members: proposed, scheduled, rejected, expired, stopped,'
    + ' dispatched (no notification reached the assignee), notified, accepted, unassigned, awaiting_acceptance or done. Card owner, claimer, workflow step executors and the person who decided'
    + ' are listed separately. started is true only after the card owner accepted the work. Without dispatchId it lists recent dispatches.',
    { dispatchId: text(64, 'A dispatchId returned by aigile_dispatch_work.') }, [], { read: true }),
];
const byName = new Map(tools.map(t => [t.name, t]));
function pick(source, keys) {
  return Object.fromEntries(keys.map(k => [k, source[k]]));
}

function valid({ definition: { inputSchema: { properties, required } }, change }, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !required.every(k => Object.hasOwn(args, k))) return false;
  if (change && !change.some(k => Object.hasOwn(args, k))) return false;
  return Object.entries(args).every(([k, v]) => {
    const p = properties[k];
    if (!p) return false;
    if (Object.hasOwn(p, 'const')) return v === p.const;
    if (p.enum) return p.enum.includes(v);
    if (p.type === 'integer') return Number.isSafeInteger(v) && v >= p.minimum;
    return typeof v === 'string' && !!v.trim() && v.length <= p.maxLength && (!p.pattern || new RegExp(p.pattern).test(v));
  });
}
const canonical = value => JSON.stringify(Object.keys(value).sort().map(k => [k, value[k]]));
const outcome = (result, value, extra = {}) => ({ result, value, ...extra });
const denied = code => outcome('refused', { error: 'ACCESS_DENIED', ...(code ? { code } : {}), next: 'Nothing changed. The secretary is not allowed to do this here.' });
const clarify = next => outcome('failed', { error: 'CLARIFY', next: next || 'Nothing changed. Ask the owner to confirm the project, the exact card number and the change.' });
const notFound = () => outcome('failed', { error: 'NOT_FOUND', next: 'Nothing changed. Ask the owner for the exact card number in the connected project.' });
const conflict = latest => outcome('failed', { error: 'VERSION_CONFLICT', latest,
  next: 'Nothing changed. Show the latest state to the owner and ask them to reconfirm before a new request with a new requestId.' });
const unconfirmed = latest => ({ error: 'WRITE_UNCONFIRMED', ...(latest ? { latest } : {}),
  next: 'The result is unknown. Do not report success. Read the current state with aigile_card_context before deciding anything.' });

// Card lookups and calls for one secretary identity. Everything is scoped to the
// connected project and resolved again from Aigile on every use.
export { scope as secretaryScope };
function scope(identity, { db, seqOfCardId, pubNo, actAs }) {
  const { agentId, workspaceId } = identity;
  const agent = () => db.get("SELECT * FROM participants WHERE id = ? AND owner_id = ? AND workspace_id = ? AND kind = 'ai' AND is_external = 1",
    agentId, identity.ownerId, workspaceId);
  const board = () => db.get('SELECT name, board_revision FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL AND archived = 0',
    identity.project, workspaceId);
  async function card(number) {
    const seq = await seqOfCardId(number);
    if (!Number.isSafeInteger(seq)) return null;
    return db.get(`SELECT c.* FROM cards c JOIN projects p ON p.id = c.project WHERE c.seq = ? AND c.project = ? AND c.type <> ?
      AND p.workspace_id = ? AND p.deleted_at IS NULL`, seq, identity.project, NOTE, workspaceId);
  }
  const editable = c => c.owner_id === agentId || (!c.owner_id && c.created_by === agentId);
  const view = c => ({ cardId: pubNo(c), title: c.title, status: c.status, version: c.version, editable: editable(c) });
  const act = async (method, path, body, approval) => {
    const me = await agent();
    return me ? actAs(me, method, path, body, approval) : { status: 403, body: { error: { code: 'SECRETARY_FORBIDDEN' } } };
  };
  return { agent, board, card, editable, view, act };
}

export function secretaryCards(deps) {
  const { db, sha256, approvals, allowed, ApiError, pubNo } = deps;
  // The plan's ChatGPT connection still exists, may write and is allowed now.
  const connected = async plan => {
    const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
    return !!grant && grant.ai_id === plan.agent_id && grant.owner_id === plan.owner_id && grant.workspace_id === plan.workspace_id
      && hasScope(grant, 'cards.write') && await allowed({ ...grant, project: plan.project });
  };
  defineDispatchApproval({ db, approvals, ApiError, pubNo, connected, identityOf, scopeOf: identity => scope(identity, deps), takers: deps.takers });
  // Standing work runs as Aigile's own job under the owner's standing grant, not
  // under a ChatGPT connection, which may be disconnected while the work waits.
  const standing = standingDispatcher({ db, pubNo, scopeOf: identity => scope(identity, deps), takers: deps.takers,
    withWorkspaceWrite: deps.withWorkspaceWrite ?? ((_, callback) => callback()) });
  // Another member's card changes only after the owner approves this exact change
  // and card version in Aigile. Execution reruns every check and writes once.
  approvals.define({
    action: OTHER_CARD,
    async authorize(plan) {
      if (!await connected(plan)) return false;
      const identity = identityOf(plan);
      if (!await canSecretary(db, { ...identity, action: 'card.create' })) return false;
      const { cardId, version } = JSON.parse(plan.payload);
      const c = await scope(identity, deps).card(cardId);
      return !!c && c.version === version;
    },
    async execute(plan) {
      const { card, act } = scope(identityOf(plan), deps);
      const { cardId, version, change } = JSON.parse(plan.payload);
      const key = [plan.agent_id, `approval:${plan.id}:${plan.version}`];
      const claim = await db.run(`INSERT INTO secretary_requests (agent_id, request_id, tool, args_hash, state, updated_at)
        VALUES (?,?,?,?,'pending',?) ON CONFLICT(agent_id, request_id) DO NOTHING`, ...key, OTHER_CARD, plan.payload, new Date().toISOString());
      if (!claim.changes) {
        const row = await db.get('SELECT * FROM secretary_requests WHERE agent_id = ? AND request_id = ?', ...key);
        if (row?.state === 'done') return JSON.parse(row.result);
        // A previous attempt stopped without a recorded outcome; never write twice.
        throw new ApiError(409, 'WRITE_UNCONFIRMED', '無法確認先前的修改結果');
      }
      const c = await card(cardId);
      const r = c && c.version === version
        ? await act('PATCH', '/api/cards/' + encodeURIComponent(pubNo(c)), { ...change, version }, { id: plan.id, cardSeq: c.seq })
        : { status: 409, body: { error: { code: 'CONFLICT' } } };
      if (r.status >= 300) {
        await db.run("DELETE FROM secretary_requests WHERE agent_id = ? AND request_id = ? AND state = 'pending'", ...key);
        throw new ApiError(r.status >= 500 ? 409 : r.status, r.body?.error?.code || 'REFUSED', '核准的修改未執行');
      }
      const after = await card(cardId);
      const receipt = { cardId: pubNo(after), title: after.title, status: after.status, version: after.version };
      await db.run("UPDATE secretary_requests SET state = 'done', result = ?, updated_at = ? WHERE agent_id = ? AND request_id = ?",
        JSON.stringify(receipt), new Date().toISOString(), ...key);
      return receipt;
    },
    result: receipt => receipt,
  });
  const forConnection = grant => forGrant(grant, { ...deps, standing });
  forConnection.runStanding = at => standing.run(at);
  return forConnection;
}

function forGrant(grant, deps) {
  const { db, pubNo, sha256, approvals, standing } = deps;
  const identity = identityOf(grant);
  const { agentId } = identity;
  const share = async (categories, value, action = 'read') => {
    const [out] = await filterExternalSharing(db, { ...identity, service: 'chatgpt', action }, [{ categories, value }]);
    return out ?? null;
  };
  const { agent, board, card, editable, view, act } = scope(identity, deps);
  // Aigile error codes are safe to return; their messages may name people or projects.
  function failure(r) {
    const code = r.body?.error?.code;
    if (r.status >= 500 || r.status === 429) throw new Error('Unexpected status ' + r.status);
    if (r.status === 401 || r.status === 403) return denied(code);
    if (r.status === 404) return notFound();
    return outcome('failed', { error: 'REFUSED', code: typeof code === 'string' ? code : 'INVALID_REQUEST', next: 'Nothing changed. Explain this to the owner.' });
  }
  const dispatch = dispatchOperations({ db, pubNo, sha256, approvals, standing, identity, connection: grant.code_hash, act, card,
    share: (categories, values) => filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' }, values.map(value => ({ categories, value }))),
    outcome, clarify, failure, takers: deps.takers });
  async function done(c, extra = {}) {
    const me = await agent();
    return { project: identity.project, ...view(c), secretary: { participantId: agentId, name: me?.name }, ...extra };
  }

  const writes = {
    dispatch: args => dispatch.propose(args),
    async 'card.create'(args) {
      const b = await board();
      if (!b) return denied();
      if (args.boardVersion !== b.board_revision) return conflict({ project: identity.project, boardVersion: b.board_revision });
      const { project: _p, boardVersion: _v, confirmed: _c, requestId: key, ...body } = args;
      const r = await act('POST', '/api/cards', { ...body, project: identity.project, requestId: 'sec_' + key });
      if (r.status >= 300) return failure(r);
      const c = await card(r.body.cardId);
      if (!c) throw new Error('Created card is not readable');
      return outcome(r.body.duplicate ? 'duplicate' : 'allowed', await done(c, r.body.duplicate ? { duplicate: true } : {}),
        { after: { cardId: pubNo(c), version: c.version } });
    },
    async 'card.update'(args) {
      const c = await card(args.cardId);
      if (!c) return notFound();
      if (c.version !== args.version) return conflict(view(c));
      const { project: _p, cardId: _id, version: _v, confirmed: _c, requestId: _k, ...change } = args;
      const before = { cardId: pubNo(c), version: c.version };
      if (!editable(c)) {
        // The approval key is derived from the request key, so a retry reaches the same plan.
        const plan = await approvals.request(identity, { action: OTHER_CARD, connection: grant.code_hash,
          requestId: 'u' + (await sha256(args.requestId)).slice(0, 40), payload: { cardId: before.cardId, version: c.version, change } });
        if (plan.error) return plan.error === 'ACCESS_DENIED' ? { ...denied(), before } : outcome('failed', { error: 'REFUSED', code: plan.error, next: plan.next }, { before });
        return outcome('refused', { error: 'APPROVAL_REQUIRED', approval: plan, latest: view(c),
          next: 'Nothing changed yet. Another member owns this card. Show this exact change to the owner, who must approve it at approval.reviewUrl in Aigile. Then call aigile_resume_approval with approval.id and approval.version.' },
        { approval: 'pending', before });
      }
      const r = await act('PATCH', '/api/cards/' + encodeURIComponent(before.cardId), { ...change, version: c.version });
      if (r.status === 409 && r.body?.error?.code === 'CONFLICT') {
        const latest = await card(args.cardId);
        return latest ? conflict(view(latest)) : notFound();
      }
      if (r.status >= 300) return { ...failure(r), before };
      const after = await card(args.cardId);
      if (!after) throw new Error('Updated card is not readable');
      return outcome('allowed', await done(after), { before, after: { cardId: pubNo(after), version: after.version } });
    },
    async comment(args) {
      const c = await card(args.cardId);
      if (!c) return notFound();
      if (c.version !== args.version) return conflict(view(c));
      // Leading tags claim cards or mark them blocked; formal state changes need aigile_card_update.
      if (/^\s*\[/.test(args.text)) return clarify('Nothing changed. Do not start a comment with a [tag]. Change the card status with aigile_card_update.');
      const ref = { cardId: pubNo(c), version: c.version };
      const r = await act('POST', '/api/messages', { project: identity.project, cardId: ref.cardId, text: args.text, requestId: 'sec_' + args.requestId });
      if (r.status >= 300) return { ...failure(r), before: ref };
      const messageId = r.body?.messageId, duplicate = r.status === 200;
      if (!messageId || r.body.cardLinked !== true) throw new Error('Comment is not linked to the card');
      return outcome(duplicate ? 'duplicate' : 'allowed', { project: identity.project, cardId: ref.cardId, messageId,
        secretary: { participantId: agentId, name: (await agent())?.name }, ...(duplicate ? { duplicate: true } : {}) }, { before: ref, after: ref });
    },
  };

  // One stored outcome per request key: identical retries replay it, and a
  // retry while the first attempt is still running changes nothing.
  async function once(spec, args) {
    const key = [agentId, args.requestId];
    const hash = await sha256(canonical({ tool: spec.name, ...args }));
    const now = new Date().toISOString();
    await db.run('DELETE FROM secretary_requests WHERE agent_id = ? AND updated_at < ?', agentId, new Date(Date.now() - RETAIN_MS).toISOString());
    const claim = await db.run(`INSERT INTO secretary_requests (agent_id, request_id, tool, args_hash, state, updated_at)
      VALUES (?,?,?,?,'pending',?) ON CONFLICT(agent_id, request_id) DO NOTHING`, ...key, spec.name, hash, now);
    if (!claim.changes) {
      const row = await db.get('SELECT * FROM secretary_requests WHERE agent_id = ? AND request_id = ?', ...key);
      const busy = outcome('retry', { error: 'IN_PROGRESS', next: 'The same request is still running. Retry later with the same requestId and identical arguments.' });
      if (!row) return busy;
      if (row.tool !== spec.name || row.args_hash !== hash) {
        return outcome('failed', { error: 'REQUEST_ID_REUSED', next: 'Nothing changed. This requestId belongs to a different operation; use a new one.' });
      }
      if (row.state === 'done') {
        const stored = JSON.parse(row.result);
        // Standing work moves on after the first answer; replay its current stage.
        const fresh = spec.kind === 'dispatch' ? await dispatch.replay(stored) : null;
        return outcome('duplicate', { ...(fresh ?? stored), duplicate: true });
      }
      const stale = row.state === 'pending' && Date.parse(row.updated_at) < Date.now() - STALE_MS;
      if (row.state === 'pending' && !stale) return busy;
      // Only Aigile's own request keys make a stale create or comment safe to run again.
      if (stale && spec.replaySafe) {
        const resumed = await db.run(`UPDATE secretary_requests SET updated_at = ?
          WHERE agent_id = ? AND request_id = ? AND state = 'pending' AND updated_at = ?`, now, ...key, row.updated_at);
        if (!resumed.changes) return busy;
      } else {
        if (stale) await db.run("UPDATE secretary_requests SET state = 'unknown', updated_at = ? WHERE agent_id = ? AND request_id = ? AND state = 'pending'", now, ...key);
        const c = args.cardId && await card(args.cardId);
        return outcome('failed', unconfirmed(c ? view(c) : null));
      }
    }
    let result;
    try {
      result = await writes[spec.kind](args);
    } catch (error) {
      // Creates and comments are idempotent in Aigile itself, so they may run again.
      // An update with an unknown outcome is never repeated.
      if (spec.replaySafe) await db.run("DELETE FROM secretary_requests WHERE agent_id = ? AND request_id = ? AND state = 'pending'", ...key);
      else await db.run("UPDATE secretary_requests SET state = 'unknown', updated_at = ? WHERE agent_id = ? AND request_id = ?", new Date().toISOString(), ...key);
      throw error;
    }
    await db.run("UPDATE secretary_requests SET state = 'done', result = ?, updated_at = ? WHERE agent_id = ? AND request_id = ?",
      JSON.stringify(result.value), new Date().toISOString(), ...key);
    return result;
  }

  async function perform(spec, args) {
    if (!valid(spec, args)) return clarify();
    if (!await share(spec.categories, true, spec.permission)) return denied();
    if (spec.kind === 'dispatch.track') return await board() ? dispatch.track(args) : denied();
    if (spec.kind === 'read') {
      const b = await board();
      if (!b) return denied();
      if (!args.cardId) {
        const me = await agent();
        // Only members who may receive a comment in this project; read-only members are left out.
        const list = await act('GET', '/api/projects/' + encodeURIComponent(identity.project) + '/members');
        if (list.status !== 200) return failure(list);
        const writable = list.body.members.filter(m => m.role !== 'viewer' && m.participantId !== agentId);
        const members = writable.map(m => ({ name: m.name, mention: '@' + m.name + '·' + m.shortCode, memberType: m.memberType }));
        return outcome('allowed', { project: identity.project, projectName: b.name, boardVersion: b.board_revision,
          secretary: { participantId: agentId, name: me?.name }, statuses, members, standing: await dispatch.standingGrants(writable) });
      }
      const c = await card(args.cardId);
      return c ? outcome('allowed', { project: identity.project, ...view(c) }) : notFound();
    }
    if (args.project !== identity.project) return clarify('Nothing changed. This connection does not serve that project. Ask the owner to confirm the project.');
    return once(spec, args);
  }

  return {
    names: tools.map(t => t.name),
    async tools() {
      const listed = await Promise.all(tools.map(t => share(t.categories, t.definition, t.permission)));
      return listed.filter(Boolean);
    },
    async call(name, args) {
      const spec = byName.get(name);
      let result;
      try {
        result = await perform(spec, args);
      } catch (error) {
        console.error('secretary write failed:', error?.message);
        result = outcome('failed', unconfirmed(null));
      }
      await recordSecretaryActivity(db, { ...identity, action: spec.audit, result: result.result, source: 'interactive',
        basis: 'delegation', approval: result.approval ?? 'not_required', before: result.before, after: result.after });
      // Values leave Aigile only through the sharing filter, including errors with the latest state.
      return await share(spec.categories, result.value) ?? { error: 'ACCESS_DENIED', next: 'Nothing can be shown here.' };
    },
  };
}
