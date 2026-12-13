import { canSecretary } from './secretary-authz.js';
import { canPropose, eligibleTarget } from './standing-grants.js';
import { CLAIM_LOG } from './cards.js';
import { STANDING_ID, dueTime } from './standing-dispatch.js';
import { hasV2, isDecision, isV2 } from './flow-v2.js';
import { ownersOf, typeFlow } from './workflow.js';

/**
 * The first-step executors a project's workflow would hand a new card of `type` to instead of
 * `ownerId`, or null when the assignee keeps it. The engine moves a card to whoever does the
 * step that is up, so a dispatch to anyone else would end up with someone the owner did not approve.
 * workflow: { read(project), v2On(project) }; roleNamesIn(person, project) lists the person's roles there.
 */
export async function workflowTakers({ workflow, people, roleNamesIn }, { project, type, ownerId }) {
  if (!await workflow.v2On(project)) return null;
  const definition = await workflow.read(project);
  const flowId = typeFlow(definition, type);
  const flow = flowId && definition.flows.find(f => f.id === flowId);
  if (!flow || !hasV2(flow)) return null;
  const person = people.get(ownerId);
  const fits = o => (o.kind === 'person' ? o.id === ownerId : o.kind === 'role' && !!person && roleNamesIn(person, project).includes(o.id));
  const first = flow.steps.filter(s => isV2(s) && !s.dependsOn?.length && !isDecision(s) && !s.auto && s.scope !== 'batch');
  const takers = first.filter(s => ownersOf(s).length && !ownersOf(s).some(fits));
  if (!takers.length) return null;
  return [...new Set(takers.flatMap(s => ownersOf(s).map(o => (o.kind === 'person' ? people.get(o.id)?.name ?? '' : o.id))))];
}

// New work for another project member, proposed by the external secretary.
//
// With delegated dispatch rights the owner approves the exact assignment in
// Aigile and the secretary then creates one card owned by the assignee. Without
// them it becomes an ordinary dispatch suggestion that a project member adopts
// or skips in Aigile; no AI can adopt it. Either way the new card is a to-do
// card for the assignee, never a hand-over that waits for their acceptance.
//
// Inside a standing grant the owner confirmed in Aigile for this project, work
// type and assignee, the card is created without a per-instance approval, now
// or at a scheduled time; anything outside it takes one of the paths above.
//
// Tracking reads only Aigile records. Being notified, accepting (a claim by the
// card owner), finishing and acceptance by a reviewer are separate stages, so a
// card moved to in progress by someone else is never reported as started.
export const DISPATCH = 'card.dispatch';
const WORK = ['title', 'reason', 'next', 'criteria'];
const LIST = 20;
const suggestionNo = /^S-(\d+)$/;
const planId = /^[0-9a-f-]{36}$/;
const pick = (args, keys) => Object.fromEntries(keys.filter(k => args[k] !== undefined).map(k => [k, args[k]]));
// Board columns: finished work that nobody verified waits for acceptance, as on the board.
const awaitingAcceptance = (c, flow) => c.status === '待確認'
  || (c.status === '已完成' && !c.verified_at && !flow && c.type !== '決策');

const NEXT = {
  adoption: 'Nothing is assigned yet. This is a proposal in Aigile: a project member with edit rights must adopt or skip it there. The secretary cannot adopt it.',
  approval: 'Nothing is assigned yet. Show this exact assignment to the owner, who must approve it at approval.reviewUrl in Aigile. Then call aigile_resume_approval with approval.id and approval.version.',
  approved: 'The owner approved. Call aigile_resume_approval with this approval id and version to create the card.',
  rejected: 'Rejected in Aigile. Nothing was assigned. Do not retry it.',
  expired: 'This proposal can no longer be used and nothing was assigned. Preview it again only if the owner still wants it.',
  dispatched: 'The card exists, but no notification reached the assignee. Tell the owner. Do not say the work has started.',
  unassigned: 'The card no longer has an owner, so nobody is doing this work. Tell the owner.',
  notified: 'The assignee was notified but has not accepted the work. Do not say the work has started.',
  accepted: 'The assignee accepted the work.',
  awaiting_acceptance: 'The work is waiting for acceptance. It is not finished until it is accepted.',
  done: 'The work is done.',
  missing: 'The card is no longer visible to the secretary.',
  scheduled: 'Nothing is assigned yet. Aigile assigns it at scheduledFor only if the standing authorization still covers it then. Do not say it is assigned.',
  stopped: 'Nothing was assigned. The standing authorization ended or no longer covers this work. Do not retry. Tell the owner; only a standing authorization the owner confirms again in Aigile covers new work.',
  notCovered: 'No standing authorization covers this work type and assignee, so it was handled as an ordinary dispatch.',
};

// Project members who may receive new work now: writable members other than this secretary.
export async function assignees(act, identity) {
  const list = await act('GET', '/api/projects/' + encodeURIComponent(identity.project) + '/members');
  if (list.status !== 200) return null;
  return list.body.members.filter(m => m.role !== 'viewer' && m.participantId !== identity.agentId)
    .map(m => ({ participantId: m.participantId, name: m.name, mention: '@' + m.name + '·' + m.shortCode, memberType: m.memberType }));
}

/**
 * Create the to-do card of one approved assignment as the secretary. key is Aigile's
 * request key, so a retry returns the same card instead of a second one.
 * scope: { act, card } of the secretary in the target project.
 */
export async function dispatchCard({ act, card }, { pubNo, ApiError, takers }, { approvalId, key, project, work, ownerId }) {
  // Refuse before anything exists when the workflow would hand the card to someone else.
  if (takers && await takers({ project, type: '工作', ownerId })) throw new ApiError(409, 'WORKFLOW_ASSIGNS', '流程會把新卡交給別人，未派工');
  const r = await act('POST', '/api/cards', { project, type: '工作', status: '待處理', ...pick(work, WORK), ownerId, requestId: key },
    { id: approvalId, dispatch: { ownerId, project } });
  const c = r.status < 300 && await card(r.body.cardId);
  if (!c) throw new ApiError(r.status >= 300 && r.status < 500 ? r.status : 409, r.body?.error?.code || 'REFUSED', '核准的派工未執行');
  // The card exists: report it as it is, even if the workflow has since moved it to someone else.
  return { cardId: pubNo(c), status: c.status, version: c.version, ...(c.owner_id !== ownerId ? { reassigned: true } : {}) };
}

/**
 * Register the approval-gated dispatch. connected(plan) rechecks the ChatGPT
 * connection; scopeOf(identity) gives { card, act } for the plan's secretary.
 */
export function defineDispatchApproval({ db, approvals, ApiError, pubNo, connected, scopeOf, identityOf, takers }) {
  approvals.define({
    action: DISPATCH,
    async authorize(plan) {
      if (!await connected(plan)) return false;
      const identity = identityOf(plan);
      if (!await canSecretary(db, { ...identity, action: 'dispatch.plan' })) return false;
      const { assignee } = JSON.parse(plan.payload);
      return eligibleTarget(db, { workspaceId: plan.workspace_id, project: plan.project, targetId: assignee.participantId });
    },
    // Aigile's own request key makes a retry return the same card.
    async execute(plan) {
      const p = JSON.parse(plan.payload);
      return dispatchCard(scopeOf(identityOf(plan)), { pubNo, ApiError, takers }, { approvalId: plan.id, key: 'dispatch:' + plan.id,
        project: plan.project, work: p, ownerId: p.assignee.participantId });
    },
    result: receipt => receipt,
  });
}

export function dispatchOperations({ db, pubNo, sha256, approvals, standing, identity, connection, act, card, share, outcome, clarify, failure, takers }) {
  const { agentId, ownerId, workspaceId, project } = identity;
  const names = async ids => new Map((await db.all('SELECT id, name, kind FROM participants WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify([...new Set(ids.filter(Boolean))]))).map(p => [p.id, { name: p.name, memberType: p.kind }]));
  const still = (action, targetId) => canSecretary(db, { ...identity, action })
    .then(ok => ok && eligibleTarget(db, { workspaceId, project, targetId }));

  async function propose(args) {
    const people = await assignees(act, identity);
    if (!people) return failure({ status: 403 });
    const target = people.find(m => m.mention === args.assignee);
    const unclear = 'Nothing changed. Use the exact mention of a member who can take work, from aigile_card_context.'
      + ' Read-only members, other secretaries and this secretary cannot be assigned.';
    if (!target || !await eligibleTarget(db, { workspaceId, project, targetId: target.participantId })) return clarify(unclear);
    const work = pick(args, WORK);
    const assignee = { name: target.name, mention: target.mention, memberType: target.memberType };
    const due = dueTime(args.notBefore);
    if (due === undefined) return clarify('Nothing changed. notBefore must be an ISO 8601 time with an offset, at most 30 days ahead.');
    const to = takers && await takers({ project, type: '工作', ownerId: target.participantId });
    if (to) return outcome('refused', { error: 'WORKFLOW_ASSIGNS', to, project, assignee, work, started: false,
      next: 'Nothing changed. This project\'s workflow hands new work to its first step\'s executor (to), so the card would not stay with this assignee. Dispatch to one of them, or ask the owner to change the workflow in Aigile.' });
    const grantId = args.workType !== undefined && await covering(args.workType, target.participantId);
    if (grantId) {
      const made = await standing.create(identity, { grantId, workType: args.workType, targetId: target.participantId, connection,
        requestId: args.requestId, work, why: args.why, due });
      if (made.refused) return outcome('refused', { error: 'ACCESS_DENIED', next: NEXT.stopped });
      const value = { project, ...await fromStanding(made.row), ...(made.duplicate ? { duplicate: true } : {}) };
      return outcome(made.duplicate ? 'duplicate' : value.stage === 'stopped' ? 'refused' : 'allowed', value);
    }
    if (args.notBefore !== undefined) {
      return clarify('Nothing changed. Only work covered by a standing authorization from aigile_card_context can be scheduled.');
    }
    const base = { project, assignee, work, started: false, stage: 'proposed', ...(args.workType !== undefined ? { standing: 'not_covered' } : {}) };
    if (await canSecretary(db, { ...identity, action: 'dispatch.plan' })) {
      const plan = await approvals.request(identity, { action: DISPATCH, connection,
        requestId: 'd' + (await sha256(args.requestId)).slice(0, 40),
        payload: { ...work, why: args.why, assignee: { participantId: target.participantId, ...assignee } } });
      if (plan.error) return outcome(plan.error === 'ACCESS_DENIED' ? 'refused' : 'failed', { error: plan.error === 'ACCESS_DENIED' ? 'ACCESS_DENIED' : 'REFUSED',
        code: plan.error, next: 'Nothing changed. ' + plan.next });
      return outcome('allowed', { ...base, dispatchId: plan.id, path: 'approval', awaiting: 'owner_approval', approval: plan, next: NEXT.approval },
        { approval: 'pending' });
    }
    const r = await act('POST', '/api/suggestions', { kind: 'create', project, ...work, ownerId: target.participantId, why: args.why,
      requestId: 'sec_' + args.requestId });
    if (r.body?.error?.code === 'TOO_MANY_SUGGESTIONS') return outcome('failed', { error: 'REFUSED', code: 'TOO_MANY_SUGGESTIONS',
      next: 'Nothing changed. Too many proposals are still waiting in Aigile. Ask the owner to handle them, then use a new requestId.' });
    if (r.status >= 300) return failure(r);
    return outcome(r.body.duplicate ? 'duplicate' : 'allowed', { ...base, dispatchId: r.body.suggestionId, path: 'proposal',
      awaiting: 'adoption', next: NEXT.adoption, ...(r.body.duplicate ? { duplicate: true } : {}) });
  }

  // The current stage of one card created by a dispatch for assigneeId.
  async function progress(seq, people, assigneeId) {
    const c = await db.get(`SELECT c.* FROM cards c JOIN projects p ON p.id = c.project WHERE c.seq = ? AND c.project = ?
      AND p.workspace_id = ? AND p.deleted_at IS NULL`, seq, project, workspaceId);
    if (!c) return { stage: 'missing', started: false, next: NEXT.missing };
    const cardId = pubNo(c);
    const [claims, accepted, notice, detail] = await Promise.all([
      db.all(`SELECT by_id, at FROM card_log WHERE card_seq = ? AND via = ? ORDER BY id`, seq, CLAIM_LOG),
      c.owner_id ? db.get('SELECT at FROM card_log WHERE card_seq = ? AND via = ? AND by_id = ? ORDER BY id LIMIT 1', seq, CLAIM_LOG, c.owner_id) : null,
      db.get(`SELECT n.status, n.created_at, n.acked_at FROM notifications n JOIN card_msgs m ON m.message_id = n.message_id
        WHERE m.card_seq = ? AND n.recipient_id = ? ORDER BY n.created_at LIMIT 1`, seq, assigneeId),
      act('GET', '/api/cards/' + encodeURIComponent(cardId)),
    ]);
    const claim = claims.at(-1);
    const flow = detail.status === 200 && detail.body.workflow?.flowId ? detail.body.workflow : null;
    const who = new Map([...people, ...await names([c.owner_id, c.wait_for_id, c.verified_by, claim?.by_id])]);
    const person = id => (id && who.get(id)) || null;
    // Executors come from the step's role and approvers from its pending approval, as the board shows them.
    const waiting = new Map((flow?.next ?? []).filter(s => s.needsApproval && s.approval).map(s => [s.stepId, s.approval]));
    const steps = flow?.steps && await share(['projects', 'cards', 'workflows'], flow.steps.map(s => ({
      name: s.name, status: s.status, executors: s.assignee?.names ?? [],
      ...(waiting.has(s.stepId) ? { approvers: waiting.get(s.stepId).missing.map(m => m.name) } : {}) })));
    const notification = notice ? { state: notice.status === 'acked' ? 'seen' : 'delivered', at: notice.created_at, ...(notice.acked_at ? { seenAt: notice.acked_at } : {}) }
      : { state: accepted ? 'unknown' : 'failed' };
    const stage = ['已完成', '已封存'].includes(c.status) && !awaitingAcceptance(c, flow)
      ? 'done' : awaitingAcceptance(c, flow) ? 'awaiting_acceptance' : !c.owner_id ? 'unassigned'
        : accepted ? 'accepted' : notice ? 'notified' : 'dispatched';
    const out = {
      stage, started: !!accepted,
      card: { cardId, title: c.title, status: c.status, version: c.version, owner: person(c.owner_id),
        claimer: claim ? { ...person(claim.by_id), at: claim.at } : null,
        waitingFor: person(c.wait_for_id), ...(c.status === '已完成' ? { verifiedBy: person(c.verified_by) } : {}),
        ...(steps ? { steps } : {}) },
      notification, ...(accepted ? { acceptedAt: accepted.at } : {}),
      next: NEXT[stage],
    };
    if (c.status === '受阻') out.blocked = true;
    if (!accepted && c.status === '進行中') out.warning = 'The card says in progress, but the assignee has not accepted it. Do not say the work has started.';
    if (claim && claim.by_id !== c.owner_id) out.warning = 'Someone other than the card owner claimed this card.';
    if (c.owner_id && c.owner_id !== assigneeId) out.warning = 'The card owner changed after the dispatch.';
    return out;
  }

  async function fromSuggestion(row) {
    const p = JSON.parse(row.payload);
    const people = await names([p.ownerId, row.resolved_by]);
    const base = { dispatchId: 'S-' + row.id, path: 'proposal', createdAt: row.created_at,
      assignee: people.get(p.ownerId) ?? null, work: { title: p.title } };
    if (row.state === 'skipped') return { ...base, stage: 'rejected', started: false, decidedBy: people.get(row.resolved_by) ?? null,
      decidedAt: row.resolved_at, next: NEXT.rejected };
    if (row.state === 'pending') {
      // A proposal that could no longer be adopted counts as expired.
      if (!await still('suggest', p.ownerId)) return { ...base, stage: 'expired', started: false, next: NEXT.expired };
      return { ...base, stage: 'proposed', awaiting: 'adoption', started: false, next: NEXT.adoption };
    }
    return { ...base, decidedBy: people.get(row.resolved_by) ?? null, decidedAt: row.resolved_at,
      ...(row.result_card_seq ? await progress(row.result_card_seq, people, p.ownerId) : { stage: 'missing', started: false, next: NEXT.missing }) };
  }

  async function fromApproval(plan) {
    const p = JSON.parse(plan.payload);
    const base = { dispatchId: plan.id, path: 'approval', createdAt: plan.created_at,
      assignee: { name: p.assignee.name, mention: p.assignee.mention, memberType: p.assignee.memberType }, work: { title: p.title },
      approval: { id: plan.id, version: plan.version, state: plan.state, expiresAt: plan.expires_at } };
    const lapsed = ['pending', 'approved'].includes(plan.state) && plan.expires_at <= new Date().toISOString();
    if (lapsed || ['expired', 'invalidated'].includes(plan.state)) {
      return { ...base, approval: { ...base.approval, state: lapsed ? 'expired' : plan.state }, stage: 'expired', started: false, next: NEXT.expired };
    }
    if (plan.state === 'rejected') return { ...base, stage: 'rejected', started: false, decidedAt: plan.decided_at, next: NEXT.rejected };
    if (plan.state === 'pending') return { ...base, stage: 'proposed', awaiting: 'owner_approval', started: false, next: NEXT.approval };
    if (plan.state !== 'completed') return { ...base, stage: 'proposed', awaiting: 'resume', started: false, next: NEXT.approved };
    const seq = (await card(JSON.parse(plan.receipt).cardId))?.seq;
    return { ...base, decidedAt: plan.decided_at, ...(seq ? await progress(seq, new Map(), p.assignee.participantId) : { stage: 'missing', started: false, next: NEXT.missing }) };
  }

  // The newest active grant for exactly this work type and assignee, if the secretary may still use it.
  async function covering(workType, targetId) {
    const row = await db.get(`SELECT id FROM standing_grants WHERE agent_id = ? AND owner_id = ? AND workspace_id = ? AND project = ?
      AND work_type = ? AND target_id = ? AND ended_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
      ORDER BY created_at DESC, id LIMIT 1`, agentId, ownerId, workspaceId, project, workType, targetId, new Date().toISOString());
    return row && await canPropose(db, { ...identity, grantId: row.id, workType, targetId, action: 'dispatch.plan' }) ? row.id : null;
  }

  // Active standing grants the secretary can use now, by work type and assignee mention.
  async function standingGrants(writable) {
    if (!await canSecretary(db, { ...identity, action: 'dispatch.plan' })) return [];
    const rows = await db.all(`SELECT work_type, target_id, expires_at FROM standing_grants WHERE agent_id = ? AND owner_id = ?
      AND workspace_id = ? AND project = ? AND ended_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at, id`,
    agentId, ownerId, workspaceId, project, new Date().toISOString());
    const people = new Map(writable.map(m => [m.participantId, '@' + m.name + '·' + m.shortCode]));
    return rows.filter(g => people.has(g.target_id))
      .map(g => ({ workType: g.work_type, assignee: people.get(g.target_id), ...(g.expires_at ? { expiresAt: g.expires_at } : {}) }));
  }

  async function fromStanding(row) {
    const people = await names([row.target_id]);
    const base = { dispatchId: 'G-' + row.id, path: 'standing', createdAt: row.created_at, assignee: people.get(row.target_id) ?? null,
      work: { title: row.title }, standing: { workType: row.work_type }, ...(row.not_before > row.created_at ? { scheduledFor: row.not_before } : {}) };
    const stopped = { ...base, stage: 'stopped', started: false, next: NEXT.stopped };
    if (row.state === 'stopped') return stopped;
    if (row.state !== 'dispatched') {
      return await standing.grantActive(row) ? { ...base, stage: 'scheduled', started: false, next: NEXT.scheduled } : stopped;
    }
    return { ...base, ...(row.card_seq ? await progress(row.card_seq, new Map(), row.target_id) : { stage: 'missing', started: false, next: NEXT.missing }) };
  }
  const standingSql = 'SELECT * FROM standing_dispatches WHERE agent_id = ? AND owner_id = ? AND workspace_id = ? AND project = ?';
  // The current stage of a standing dispatch whose first answer was stored.
  async function replay(stored) {
    const n = STANDING_ID.exec(stored?.dispatchId ?? '');
    const row = n && await db.get(standingSql + ' AND id = ?', agentId, ownerId, workspaceId, project, n[1]);
    return row ? { project, ...await fromStanding(row) } : null;
  }

  const suggestionSql = `SELECT * FROM suggestions WHERE from_id = ? AND kind = 'create' AND json_extract(payload, '$.project') = ?`;
  const approvalSql = 'SELECT * FROM secretary_approvals WHERE agent_id = ? AND owner_id = ? AND workspace_id = ? AND project = ? AND action = ?';
  async function track(args) {
    if (args.dispatchId !== undefined) {
      const g = STANDING_ID.exec(args.dispatchId);
      if (g) {
        const row = await db.get(standingSql + ' AND id = ?', agentId, ownerId, workspaceId, project, g[1]);
        return row ? outcome('allowed', { project, ...await fromStanding(row) })
          : clarify('Nothing found. Use a dispatchId returned by aigile_dispatch_work, or omit it to list recent dispatches.');
      }
      const n = suggestionNo.exec(args.dispatchId);
      const row = n ? await db.get(suggestionSql + ' AND id = ?', agentId, project, Number(n[1]))
        : planId.test(args.dispatchId) ? await db.get(approvalSql + ' AND id = ?', agentId, ownerId, workspaceId, project, DISPATCH, args.dispatchId) : null;
      if (!row) return clarify('Nothing found. Use a dispatchId returned by aigile_dispatch_work, or omit it to list recent dispatches.');
      return outcome('allowed', { project, ...await (n ? fromSuggestion(row) : fromApproval(row)) });
    }
    const [proposals, plans, standingRows] = await Promise.all([
      db.all(suggestionSql + ' ORDER BY id DESC LIMIT ?', agentId, project, LIST),
      db.all(approvalSql + ' ORDER BY created_at DESC LIMIT ?', agentId, ownerId, workspaceId, project, DISPATCH, LIST),
      db.all(standingSql + ' ORDER BY created_at DESC, id LIMIT ?', agentId, ownerId, workspaceId, project, LIST),
    ]);
    const items = [...await Promise.all(proposals.map(fromSuggestion)), ...await Promise.all(plans.map(fromApproval)),
      ...await Promise.all(standingRows.map(fromStanding))]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, LIST);
    return outcome('allowed', { project, items,
      next: 'Report each stage as given. Only "accepted" or later means the assignee took the work; "done" needs no further acceptance.' });
  }

  return { propose, track, replay, standingGrants };
}
