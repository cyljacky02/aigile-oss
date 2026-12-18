// A whole project from one request: the project with its board, AI members, a
// workflow and the first cards, planned as one batch for one owner decision.
//
// Each part is built by the module that owns it (project plans, AI team plans, the
// workflow engine, card writes and dispatch); this module only orders them, says
// which parts one decision can cover and runs those. Every item is classified:
//   executable      the owner's decision on this version is enough
//   needs_approval  another decision is still required (a workspace admin's review,
//                   or a key, fee, resource, sensitive permission or launch that the
//                   owner decides separately in Aigile); this batch never performs it
//   not_executable  current rights, the plan or a failed prerequisite rule it out
//   done            it already exists from an earlier run of the same build
// An item runs only when it was executable in the approved version, its rights still
// hold and every item it depends on exists; otherwise it and its dependents wait.
// Every write is keyed by the build, so a resend, a resumed interruption or a later
// round reuses what exists and never creates a second project, member or card.
import { ROLES } from './roles.js';
import { canSecretary, plannedProjectActions } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { filterExternalSharing } from './external-sharing.js';
import { eligibleTarget } from './standing-grants.js';
import { plannedMemberId } from './secretary-team.js';
import { dispatchCard } from './secretary-dispatch.js';
import { secretaryScope } from './secretary-cards.js';
import { emptyWorkflow, validateWorkflow } from './workflow.js';
import { applyWorkflowDraft, buildPreview, compose, definitionWith } from './chatgpt-workflows.js';

export const BUILD_ACTION = 'project.build';
const MEMBER_FIELDS = ['name', 'roleKey', 'role', 'duties', 'style', 'autonomy', 'mustConfirm', 'handoff'];
const WORK = ['title', 'reason', 'next', 'criteria'];
const pick = (value, keys) => Object.fromEntries(keys.filter(k => value[k] !== undefined).map(k => [k, value[k]]));
const ran = result => ['existing', 'created'].includes(result);

/**
 * deps (server-side only):
 *   projects: projectBuilder; team: secretaryTeam plans; workflows(): the workflow engine
 *   ownerOf(identity) → the owner's current session in the workspace, or null
 *   actAs(actor, method, path, body, approval) → an internal Aigile call
 */
export function secretaryBuild({ db, projects, team, workflows, ownerOf, actAs, seqOfCardId, pubNo, ApiError }) {
  const setting = async key => {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', key);
    return row ? JSON.parse(row.value) : null;
  };
  // The project step keeps its own marker under this key; the other markers follow it.
  const keyOf = (build, part) => build + ':' + part;
  const marker = (build, part) => 'secretary-build:' + keyOf(build, part);
  const teamPlan = build => keyOf(build, 'team');
  const cardRequest = (build, key) => 'build:' + build + ':' + key;
  const changeKey = build => 'secretary:build:' + build;
  const scopeIn = identity => secretaryScope(identity, { db, seqOfCardId, pubNo, actAs });
  const shared = async (identity, categories) => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
    [{ categories, value: true }])).length === 1;
  const liveProject = (identity, id) => db.get(`SELECT id, name FROM projects WHERE id = ? AND workspace_id = ?
    AND deleted_at IS NULL AND archived = 0`, id, identity.workspaceId);
  const member = id => db.get("SELECT id, owner_id, status FROM participants WHERE id = ? AND kind = 'ai'", id);

  // The project of this build as Aigile has it now: created, requested or not yet.
  async function builtProject(identity, build) {
    const done = await setting(marker(build, 'project'));
    if (done) return { mode: 'create', projectId: done.projectId };
    const filed = await db.get(`SELECT id, status, project_id FROM project_creation_requests
      WHERE workspace_id = ? AND requester_id = ? AND request_id = ?`, identity.workspaceId, identity.ownerId, 'secretary-' + keyOf(build, 'project'));
    if (!filed) return null;
    return { mode: 'request', creationRequestId: filed.id, status: filed.status, projectId: filed.status === 'approved' ? filed.project_id : null };
  }
  async function workflowDone(build, projectId) {
    const saved = await setting(marker(build, 'workflow'));
    if (saved) return saved;
    // Saved but stopped before the marker: the engine still holds this change's key.
    if (projectId && await workflows().changeKeyOf(projectId) === changeKey(build)) {
      const now = await workflows().read(projectId);
      return { revision: now.revision };
    }
    return null;
  }
  const cardOf = (identity, build, key, projectId) => db.get(`SELECT seq, proj_no, project, owner_id FROM cards
    WHERE created_by = ? AND request_id = ? AND project = ?`, identity.agentId, cardRequest(build, key), projectId);

  // Map the build's names onto the engine's: a planned member is the person the plan will create.
  function translate(flow, ownerId, planned, refs, problems) {
    const who = w => {
      if (w.kind === 'owner') return { kind: 'person', id: ownerId };
      if (w.kind === 'member') {
        const m = planned.get(w.id);
        if (!m) {
          problems.push({ code: 'UNKNOWN_MEMBER', name: String(w.id ?? '') });
          return { kind: 'person', id: 'unknown' };
        }
        refs.add(w.id);
        return { kind: 'person', id: m.id };
      }
      if (w.kind === 'role' && !w.id) problems.push({ code: 'ROLE_REQUIRED' });
      return w;
    };
    return { ...flow, steps: flow.steps.map(s => ({ ...s, assignee: who(s.assignee),
      ...(s.conditions?.pass ? { conditions: { ...s.conditions, pass: s.conditions.pass.map(p => (p.who ? { ...p, who: p.who.map(who) } : p)) } } : {}) })) };
  }

  /**
   * Preview the whole build for the connected identity. input: { project, members, workflow, cards, alsoRequested }.
   * build: a stable id for this request, shared by every version and round.
   */
  async function preview(identity, input, { build }) {
    const items = [];
    const add = item => {
      items.push({ dependsOn: [], reasons: [], ...item });
      return items.at(-1);
    };
    const { ownerId } = identity;
    const owner = await ownerOf(identity);

    // ---- Project and board ----
    const project = add({ key: 'project', kind: 'project', change: { name: input.project.name } });
    const built = await builtProject(identity, build);
    let projectId = null, step = null;
    if (built?.projectId) {
      const row = await liveProject(identity, built.projectId);
      if (row) {
        projectId = row.id;
        Object.assign(project, { state: 'done', ref: { projectId }, change: { name: row.name, mode: built.mode } });
      } else Object.assign(project, { state: 'not_executable', reasons: [{ code: 'PROJECT_GONE' }] });
    } else if (built?.status === 'pending') {
      Object.assign(project, { state: 'needs_approval', ref: { creationRequestId: built.creationRequestId },
        reasons: [{ code: 'ADMIN_REVIEW' }], change: { name: input.project.name, mode: 'request' } });
    } else if (built) {
      Object.assign(project, { state: 'not_executable', ref: { creationRequestId: built.creationRequestId }, reasons: [{ code: 'CREATION_REQUEST_CLOSED' }] });
    } else {
      const out = await projects.preview(identity, input.project);
      if (out.denied) Object.assign(project, { state: 'not_executable', reasons: [{ code: 'PROJECT_NOT_ALLOWED' }] });
      else if (out.problems) Object.assign(project, { state: 'not_executable', reasons: out.problems.map(p => ({ code: 'PLAN_INVALID', ...p })) });
      else {
        step = out.step;
        Object.assign(project, { state: 'executable', change: step });
        // Filing is all this decision does; the workspace admin decides whether the project exists.
        if (step.mode === 'request') project.reasons.push({ code: 'ADMIN_REVIEW' });
      }
    }

    // ---- Rights in the target project: actual once it exists, predicted before ----
    const target = projectId && { ...identity, project: projectId };
    const predicted = !projectId && step?.mode === 'create' ? await plannedProjectActions(db, identity) : [];
    async function right(action) {
      if (target) return await canSecretary(db, { ...target, action }) ? null : { state: 'not_executable', reasons: [{ code: 'SECRETARY_NOT_ALLOWED', action }] };
      if (!step) return null;
      const excluded = step.delegation === 'excluded' ? [{ code: 'PROJECT_NOT_DELEGATED' }] : [];
      if (step.mode === 'request') return { state: 'needs_approval', reasons: [{ code: 'ADMIN_REVIEW', item: 'project' }, ...excluded] };
      if (excluded.length) return { state: 'not_executable', reasons: excluded };
      return predicted.includes(action) ? null : { state: 'not_executable', reasons: [{ code: 'SECRETARY_NOT_ALLOWED', action }] };
    }
    async function gate(item, action) {
      if (item.state) return;
      const r = await right(action);
      item.state = r ? r.state : 'executable';
      if (r) item.reasons.push(...r.reasons);
    }

    // ---- AI members: identities only; keys, fees, resources, permissions and launch are separate ----
    const planned = new Map();
    if (input.members?.length) {
      const teamStep = await team.preview(target || { ...identity, project: '' }, input.members, { planId: teamPlan(build) });
      const ownerBlockers = teamStep.blockers.filter(b => b.code !== 'TEAM_DELEGATION_REQUIRED');
      for (const [i, m] of teamStep.members.entries()) {
        const key = m.name ? 'member:' + m.name : 'member:#' + (i + 1);
        const item = add({ key, kind: 'member', dependsOn: ['project'], change: pick(m, MEMBER_FIELDS) });
        if (m.state === 'created') Object.assign(item, { state: 'done', ref: { memberId: m.memberId } });
        else if (m.state === 'blocked') Object.assign(item, { state: 'not_executable', reasons: m.blockers });
        else if (ownerBlockers.length) Object.assign(item, { state: 'not_executable', reasons: ownerBlockers });
        else await gate(item, 'team.plan');
        if (m.name && !planned.has(m.name)) planned.set(m.name, { id: m.memberId ?? await plannedMemberId(teamPlan(build), m.name), roleKey: m.roleKey, item });
        for (const need of m.separate) {
          add({ key: `authorization:${m.name ?? i + 1}:${need.need}`, kind: 'authorization', state: 'needs_approval', dependsOn: [key],
            reasons: [{ code: 'SEPARATE_DECISION' }], change: { member: m.name, ...need } });
        }
      }
    }
    for (const need of input.alsoRequested ?? []) {
      add({ key: 'authorization:build:' + need, kind: 'authorization', state: 'needs_approval', reasons: [{ code: 'SEPARATE_DECISION' }], change: { need } });
    }

    // ---- Workflow, through the engine's own rules ----
    if (input.workflow) {
      const refs = new Set(), problems = [];
      const draft = translate(input.workflow, ownerId, planned, refs, problems);
      const item = add({ key: 'workflow', kind: 'workflow', dependsOn: ['project', ...[...refs].map(name => planned.get(name).item.key)],
        change: { flowId: input.workflow.id, name: input.workflow.name } });
      const applied = await workflowDone(build, projectId);
      if (applied) Object.assign(item, { state: 'done', ref: applied });
      else if (problems.length) Object.assign(item, { state: 'not_executable', reasons: problems });
      else if (!await shared(identity, ['projects', 'workflows'])) Object.assign(item, { state: 'not_executable', reasons: [{ code: 'WORKFLOW_NOT_SHARED' }] });
      else {
        const checked = await checkWorkflow({ identity, owner, target, step, draft, planned, refs });
        if (checked.problems) Object.assign(item, { state: 'not_executable', reasons: checked.problems });
        else Object.assign(item.change, checked.change);
        await gate(item, 'workflow.plan');
      }
    }

    // ---- First cards: unassigned work, or new work dispatched to the owner or a planned member ----
    // A workflow that takes new work cards hands each card to its first step's executor,
    // so a dispatch must name that person; otherwise the workflow would reassign it.
    const flowPreview = items.find(i => i.kind === 'workflow')?.change.preview;
    const starters = flowPreview && (flowPreview.flow.isDefault || flowPreview.flow.cardTypes.includes('工作'))
      ? flowPreview.steps.filter(s => !s.after.length).map(s => s.owner) : null;
    // A role step keeps a card with an owner who holds that role.
    const holds = (id, role) => (id === ownerId ? owner?.role_key === role : [...planned.values()].some(m => m.id === id && m.roleKey === role));
    const startsWith = id => starters.some(o => (o.kind === 'person' ? o.id === id : o.kind === 'role' && holds(id, o.id)));
    for (const c of input.cards ?? []) {
      const kind = c.assignee ? 'dispatch' : 'card';
      const named = c.assignee?.kind === 'member' ? planned.get(c.assignee.id) : null;
      const item = add({ key: 'card:' + c.key, kind,
        dependsOn: ['project', ...(input.workflow ? ['workflow'] : []), ...(named ? [named.item.key] : [])],
        change: { ...pick(c, WORK), ...(c.assignee ? { assignee: c.assignee.kind === 'owner'
          ? { kind: 'owner', name: owner?.name ?? '' } : { kind: 'member', name: String(c.assignee.id ?? '') } } : {}) } });
      const existing = projectId && await cardOf(identity, build, c.key, projectId);
      if (existing) Object.assign(item, { state: 'done', ref: { cardId: pubNo(existing) } });
      else if (c.assignee?.kind === 'member' && !named) Object.assign(item, { state: 'not_executable', reasons: [{ code: 'UNKNOWN_MEMBER', name: String(c.assignee.id ?? '') }] });
      else if (c.assignee && starters && !startsWith(c.assignee.kind === 'owner' ? ownerId : named.id)) {
        Object.assign(item, { state: 'not_executable', reasons: [{ code: 'WORKFLOW_ASSIGNS', to: starters.map(o => o.name) }] });
      } else await gate(item, kind === 'dispatch' ? 'dispatch.plan' : 'card.create');
    }

    // ---- Dependencies: a refused prerequisite rules its dependents out; a waiting one makes them wait ----
    const byKey = new Map(items.map(i => [i.key, i]));
    for (const item of items) {
      if (item.state === 'done') continue;
      for (const dep of item.dependsOn) {
        const d = byKey.get(dep);
        if (d?.state === 'not_executable') {
          item.state = 'not_executable';
          item.reasons.push({ code: 'DEPENDS_ON', item: dep });
        } else if (d?.state === 'needs_approval' && item.state === 'executable') {
          item.state = 'needs_approval';
          item.reasons.push({ code: 'WAITING_FOR', item: dep });
        }
      }
    }
    const count = state => items.filter(i => i.state === state).length;
    return {
      build, projectName: project.change.name,
      summary: { executable: count('executable'), needsApproval: count('needs_approval'), notExecutable: count('not_executable'), done: count('done') },
      // Members are created without a token, a launch, a paid model or extra resources.
      costs: { tokens: 0, launches: 0, paidResources: 0, separateDecisions: items.filter(i => i.kind === 'authorization').length },
      items,
    };
  }

  // The engine's checks before the project exists use what the build will create: the
  // owner, the planned members and their roles. Once everything exists, a dry-run save.
  async function checkWorkflow({ identity, owner, target, step, draft, planned, refs }) {
    const bad = message => ({ problems: [{ code: 'WORKFLOW_INVALID', message: String(message ?? '') }] });
    const people = [{ id: identity.ownerId, name: owner?.name ?? '' }, ...[...planned].map(([name, m]) => ({ id: m.id, name }))];
    const ready = target && [...refs].every(name => planned.get(name).item.state === 'done');
    if (ready) {
      if (!owner) return bad('OWNER_UNAVAILABLE');
      const current = await workflows().read(target.project);
      const flow = compose(current, draft);
      const dry = await actAs(owner, 'PUT', `/api/projects/${encodeURIComponent(target.project)}/workflow?dryRun=1`,
        { ...definitionWith(current, flow), baseRevision: current.revision });
      if (dry.status === 403) return { problems: [{ code: 'OWNER_CANNOT_APPLY' }] };
      if (dry.status !== 200) return bad(dry.body?.error?.message);
      const engineOn = await workflows().v2On(target.project);
      const context = await workflows().textContext(target.project, {});
      return { change: { baseRevision: current.revision, draft, turnOnEngine: !engineOn,
        preview: buildPreview({ current, saved: dry.body, flowId: flow.id, engineOn, context }) } };
    }
    const current = target ? await workflows().read(target.project) : emptyWorkflow('');
    const engineOn = target ? await workflows().v2On(target.project) : false;
    const flow = compose(current, draft);
    let saved;
    try {
      saved = { ...validateWorkflow(definitionWith(current, flow), {
        projectName: step?.name ?? '', humans: new Set([identity.ownerId]), members: new Set(people.map(p => p.id)),
        roles: new Set([...ROLES.map(r => r.key), ...[...planned.values()].map(m => m.roleKey)].filter(Boolean)),
        repositoryUrls: new Set(), invalid: message => new ApiError(400, 'INVALID_REQUEST', message) }), warnings: [] };
    } catch (error) {
      if (error instanceof ApiError) return bad(error.message);
      throw error;
    }
    return { change: { baseRevision: current.revision, draft, turnOnEngine: !engineOn,
      preview: buildPreview({ current, saved, flowId: flow.id, engineOn, context: { roles: [], people } }) } };
  }

  /** Whether an approved version may still run: its owner is active and something in it can run. */
  async function check(identity, payload) {
    return payload.items.some(i => i.state === 'executable') && !!await ownerOf(identity);
  }

  /**
   * Run the executable items of one approved version, in dependency order, each with
   * current rights. Refusals and failures stop only their dependents. Throws only on
   * an unexpected error, so the same version can be resumed without repeating writes.
   */
  async function execute(identity, payload, approvalId) {
    const { build } = payload;
    const results = new Map();
    const set = (item, result, extra = {}) => results.set(item.key, { key: item.key, kind: item.kind, result, ...extra });
    const audit = (project, kind, result, after) => recordSecretaryActivity(db, { ...identity, project, action: 'build.' + kind, result,
      basis: 'consent', approval: 'approved', approvalId, ...(after ? { after } : {}) });
    const failed = error => ({ code: typeof error.code === 'string' ? error.code : 'REFUSED' });
    const blockedBy = item => item.dependsOn.find(dep => !ran(results.get(dep)?.result));
    const waiting = item => {
      const dep = blockedBy(item);
      if (!dep) return false;
      set(item, 'blocked', { item: dep });
      return true;
    };
    let projectId = null;

    // Project and board.
    const project = payload.items.find(i => i.key === 'project');
    const built = await builtProject(identity, build);
    if (built?.projectId && await liveProject(identity, built.projectId)) {
      projectId = built.projectId;
      set(project, 'existing', { ref: { projectId } });
    } else if (built?.status === 'pending') set(project, 'requested', { ref: { creationRequestId: built.creationRequestId } });
    else if (project.state !== 'executable' || built) set(project, 'skipped', { state: project.state });
    else {
      try {
        if (!await projects.authorize(identity, project.change)) {
          set(project, 'refused');
          await audit(identity.project, 'project', 'refused');
        } else {
          const receipt = await projects.apply(identity, project.change, keyOf(build, 'project'));
          if (receipt.mode === 'request') set(project, 'requested', { ref: { creationRequestId: receipt.creationRequestId } });
          else {
            projectId = receipt.projectId;
            set(project, 'created', { ref: { projectId } });
          }
          await audit(identity.project, 'project', 'allowed', receipt);
        }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        set(project, 'failed', failed(error));
        await audit(identity.project, 'project', 'failed');
      }
    }
    const target = projectId && { ...identity, project: projectId };

    // AI members, as one team step of the same plan id.
    const runnable = [];
    for (const item of payload.items.filter(i => i.kind === 'member')) {
      const id = item.ref?.memberId ?? (item.change.name ? await plannedMemberId(teamPlan(build), item.change.name) : null);
      const row = id && await member(id);
      if (row && row.owner_id === identity.ownerId && row.status !== 'deleted') set(item, 'existing', { ref: { memberId: id } });
      else if (item.state !== 'executable') set(item, 'skipped', { state: item.state });
      else if (!waiting(item)) runnable.push(item);
    }
    if (runnable.length) {
      const memberIds = [];
      if (!await canSecretary(db, { ...target, action: 'team.plan' })) {
        for (const item of runnable) set(item, 'refused', { code: 'SECRETARY_NOT_ALLOWED' });
      } else {
        const step = await team.preview(target, runnable.map(i => i.change), { planId: teamPlan(build) });
        let stopped = null;
        if (step.blockers.length) stopped = { code: step.blockers[0].code };
        else {
          try { await team.apply(teamPlan(build), target, step); }
          catch (error) {
            if (!(error instanceof ApiError)) throw error;
            stopped = failed(error);
          }
        }
        for (const [i, item] of runnable.entries()) {
          const planned = step.members[i];
          const id = await plannedMemberId(teamPlan(build), item.change.name);
          const row = await member(id);
          if (row && row.owner_id === identity.ownerId) {
            set(item, planned.state === 'created' ? 'existing' : 'created', { ref: { memberId: id } });
            memberIds.push(id);
          } else if (planned.state === 'blocked') set(item, 'failed', { code: planned.blockers[0]?.code ?? 'REFUSED' });
          else set(item, stopped ? 'refused' : 'failed', stopped ?? { code: 'REFUSED' });
        }
      }
      await audit(projectId, 'team', memberIds.length ? 'allowed' : 'refused', memberIds.length ? { memberIds } : null);
    }

    for (const item of payload.items.filter(i => !['project', 'member'].includes(i.kind))) {
      if (item.kind === 'authorization') {
        set(item, 'skipped', { state: 'needs_approval' });
        continue;
      }
      if (item.kind === 'workflow') {
        const applied = await workflowDone(build, projectId);
        if (applied) set(item, 'existing', { ref: applied });
        else if (item.state !== 'executable') set(item, 'skipped', { state: item.state });
        else if (!waiting(item)) {
          const owner = await ownerOf(identity);
          if (!owner || !await canSecretary(db, { ...target, action: 'workflow.plan' }) || !await shared(identity, ['projects', 'workflows'])) {
            set(item, 'refused', { code: 'SECRETARY_NOT_ALLOWED' });
            await audit(projectId, 'workflow', 'refused');
          } else {
            try {
              const receipt = await applyWorkflowDraft({ workflows, actAs, ApiError }, owner, projectId, item.change, changeKey(build));
              await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', marker(build, 'workflow'),
                JSON.stringify({ revision: receipt.revision, flowId: receipt.flowId }));
              set(item, 'created', { ref: { revision: receipt.revision, flowId: receipt.flowId } });
              await audit(projectId, 'workflow', 'allowed', { revision: receipt.revision });
            } catch (error) {
              if (!(error instanceof ApiError)) throw error;
              set(item, 'failed', failed(error));
              await audit(projectId, 'workflow', 'failed');
            }
          }
        }
        continue;
      }
      // Cards: unassigned work or dispatched work.
      const key = item.key.slice('card:'.length);
      const existing = projectId && await cardOf(identity, build, key, projectId);
      if (existing) {
        set(item, 'existing', { ref: { cardId: pubNo(existing) } });
        continue;
      }
      if (item.state !== 'executable') {
        set(item, 'skipped', { state: item.state });
        continue;
      }
      if (waiting(item)) continue;
      const assigneeId = item.change.assignee?.kind === 'owner' ? identity.ownerId
        : item.change.assignee ? await plannedMemberId(teamPlan(build), item.change.assignee.name) : null;
      const action = assigneeId ? 'dispatch.plan' : 'card.create';
      if (!await canSecretary(db, { ...target, action })
        || (assigneeId && !await eligibleTarget(db, { workspaceId: identity.workspaceId, project: projectId, targetId: assigneeId }))) {
        set(item, 'refused', { code: 'SECRETARY_NOT_ALLOWED' });
        await audit(projectId, item.kind, 'refused');
        continue;
      }
      try {
        let cardId;
        if (assigneeId) {
          ({ cardId } = await dispatchCard(scopeIn(target), { pubNo, ApiError }, { approvalId, key: cardRequest(build, key),
            project: projectId, work: item.change, ownerId: assigneeId }));
        } else {
          const r = await scopeIn(target).act('POST', '/api/cards', { project: projectId, type: '工作', status: '待處理',
            ...pick(item.change, WORK), requestId: cardRequest(build, key) });
          if (r.status >= 300) throw new ApiError(r.status >= 500 ? 409 : r.status, r.body?.error?.code || 'REFUSED', '卡片未建立');
          cardId = r.body.cardId;
        }
        set(item, 'created', { ref: { cardId } });
        await audit(projectId, item.kind, 'allowed', { cardId });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        // The card exists but the workflow handed it to its step's executor: report that, not a failure.
        const made = await cardOf(identity, build, key, projectId);
        if (made) {
          set(item, 'created', { ref: { cardId: pubNo(made) }, code: 'REASSIGNED_BY_WORKFLOW' });
          await audit(projectId, item.kind, 'allowed', { cardId: pubNo(made) });
        } else {
          set(item, 'failed', failed(error));
          await audit(projectId, item.kind, 'failed');
        }
      }
    }

    const list = payload.items.map(i => results.get(i.key));
    const memberIds = list.filter(r => r.kind === 'member' && ran(r.result)).map(r => r.ref.memberId);
    return { build, round: payload.round, ...(projectId ? { projectId } : {}), ...(memberIds.length ? { memberIds } : {}),
      items: list, remaining: list.filter(r => r.kind !== 'authorization' && !ran(r.result)).length };
  }

  // The project this build created, whether by itself or through an approved request,
  // and whatever happened to it since (archived, deleted): it stays the build's project.
  async function projectOf(identity, build) {
    const done = await setting(marker(build, 'project'));
    if (done?.projectId) return done.projectId;
    return (await db.get(`SELECT project_id FROM project_creation_requests WHERE workspace_id = ? AND requester_id = ? AND request_id = ?`,
      identity.workspaceId, identity.ownerId, 'secretary-' + keyOf(build, 'project')))?.project_id ?? null;
  }

  return { preview, check, execute, projectOf };
}
