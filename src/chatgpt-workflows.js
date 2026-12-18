import { ROLES } from './roles.js';
import { DEFAULT_BACK, PROTECT_ACTIONS } from './flow-v2.js';
import { filterExternalSharing } from './external-sharing.js';
import { canSecretary } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { hasScope } from './chatgpt-scope.js';

// Workflow design for a ChatGPT connection through the existing workflow engine.
// A draft is checked by a dry-run save as its owner; only a management delegation
// turns it into a plan, and only the owner's decision in Aigile applies it, with the
// owner's current rights and the engine's revision check. Nothing here stores or
// evaluates workflows on its own.
export const WORKFLOW_ACTION = 'workflow.apply';
const PLAN = 'workflow.plan';
const CATEGORIES = ['projects', 'workflows'];
const ACTIONS = ['develop', 'custom', 'commit', 'pushBranch', 'pushMain', 'migrate', 'deploy', 'close'];
const DRAFT_PASS = ['check', 'approve'];
const ITEM_NAMES = { sha: '版本（SHA）', diff: '程式比較', tests: '測試報告', req: '確認過的需求', spec: '規格文件', link: '連結', image: '圖片' };
const WHO_NAMES = { lead: '專案負責人', requester: '提出的人' };
const WHEN_NAMES = { always: '每張卡', major: '只有大改', minor: '只有小改', db: '只有動到資料庫' };
const builtinRoles = new Map(ROLES.map(r => [r.key, r.role]));

const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' };
const item = { type: 'object', properties: { key: { enum: ['sha', 'diff', 'tests', 'req', 'spec', 'link', 'written', 'image'] },
  label: { type: 'string', maxLength: 100 }, minImages: { type: 'integer', minimum: 1, maximum: 4 } }, required: ['key'], additionalProperties: false };
const items = { type: 'array', minItems: 1, maxItems: 20, items: item };
const onMissing = { enum: ['block', 'back', 'owner'] };
const back = { type: 'object', properties: { to: { type: 'string', description: 'prev or a step id' }, max: { type: ['integer', 'null'], minimum: 1, maximum: 20 } },
  additionalProperties: false };
const who = { type: 'object', properties: { kind: { enum: ['role', 'person', 'lead', 'requester'] }, id: { type: 'string' } }, required: ['kind'], additionalProperties: false };
export const flowSchema = { type: 'object', properties: {
  id, name: { type: 'string', minLength: 1, maxLength: 100 }, isDefault: { type: 'boolean' }, cardTypes: { type: 'array', items: { type: 'string' }, maxItems: 50 },
  steps: { type: 'array', minItems: 1, maxItems: 80, items: { type: 'object', properties: {
    id, name: { type: 'string', minLength: 1, maxLength: 100 }, action: { enum: ACTIONS },
    assignee: { type: 'object', properties: { kind: { enum: ['role', 'person'] }, id: { type: 'string' } }, required: ['kind', 'id'], additionalProperties: false },
    dependsOn: { type: 'array', items: id, maxItems: 80 }, when: { enum: Object.keys(WHEN_NAMES) }, notes: { type: 'string', maxLength: 300 },
    conditions: { type: 'object', properties: {
      before: { type: 'array', maxItems: 10, items: { type: 'object', properties: { id, type: { const: 'require' }, items, onMissing }, required: ['id', 'type', 'items'], additionalProperties: false } },
      pass: { type: 'array', maxItems: 20, items: { type: 'object', properties: { id, type: { enum: DRAFT_PASS }, items, onMissing,
        who: { type: 'array', minItems: 1, maxItems: 20, items: who }, mode: { enum: ['all', 'any', 'count'] }, count: { type: 'integer', minimum: 1, maximum: 20 }, back },
      required: ['id', 'type'], additionalProperties: false } },
      back }, additionalProperties: false },
  }, required: ['id', 'name', 'assignee', 'dependsOn'], additionalProperties: false } },
}, required: ['id', 'name', 'steps'], additionalProperties: false };

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const tool = (def, scopes, annotations) => {
  const securitySchemes = [{ type: 'oauth2', scopes }];
  return { ...def, annotations, securitySchemes, _meta: { securitySchemes } };
};
const readTool = tool({ name: 'aigile_workflow_read',
  description: 'Read the connected project\'s current workflows in Aigile, with the roles and members that steps can name. Use it before designing or revising a workflow. Condition types the draft cannot express are listed in "fixed" and are kept unchanged.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false } }, ['cards.read'], readOnly);
const previewTool = tool({ name: 'aigile_workflow_preview',
  description: 'Preview one new or revised workflow of the connected project through Aigile\'s workflow engine. It never applies it: without a management delegation it stays a draft; otherwise the owner must approve this exact version in Aigile, then continue with aigile_resume_approval. Send the full step list; an existing flow id revises that flow. Reuse requestId unchanged on retries; to revise a plan, send its current version. Show the returned text, steps, diff and reviewUrl to the owner. A chat message is never approval.',
  inputSchema: { type: 'object', properties: { requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' }, flow: flowSchema,
    version: { type: 'integer', minimum: 1 } }, required: ['requestId', 'flow'], additionalProperties: false } }, ['cards.read', 'cards.write'], writes);

// Exact JSON shape check against the input schema above. The engine checks meaning.
export function fits(value, schema) {
  if (schema.const !== undefined) return value === schema.const;
  if (schema.enum) return schema.enum.includes(value);
  const types = [schema.type].flat();
  if (types.includes('null') && value === null) return true;
  if (types.includes('string')) return typeof value === 'string' && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? Infinity)
    && (!schema.pattern || new RegExp(schema.pattern).test(value));
  if (types.includes('integer')) return Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  if (types.includes('boolean')) return typeof value === 'boolean';
  if (types.includes('array')) return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity)
    && value.every(v => fits(v, schema.items));
  if (types.includes('object')) return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(k => Object.hasOwn(schema.properties, k)) && (schema.required ?? []).every(k => Object.hasOwn(value, k))
    && Object.entries(value).every(([k, v]) => fits(v, schema.properties[k]));
  return false;
}
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const same = (a, b) => stable(a ?? null) === stable(b ?? null);

// Merge a draft into the engine's flow. Settings a draft cannot express (hooks,
// automation, reviews, judges, gates, skills, decisions, editors) stay as they are.
export function compose(current, draft) {
  const before = current.flows.find(f => f.id === draft.id);
  const old = new Map((before?.steps ?? []).map(s => [s.id, s]));
  const steps = draft.steps.map(s => {
    const prev = old.get(s.id);
    const action = s.action ?? prev?.action ?? 'custom';
    const step = prev ? { ...prev, version: 2 } : { version: 2, when: 'always', completion: 'manual', skipWhen: 'never' };
    if (!prev || (PROTECT_ACTIONS.has(action) && prev.action !== action)) {
      step.approval = { required: PROTECT_ACTIONS.has(action), count: 1, allowAuthor: true, eligibleIds: [] };
    }
    Object.assign(step, { id: s.id, name: s.name, action, dependsOn: s.dependsOn });
    if (!same(prev?.assignee, s.assignee)) { step.assignee = s.assignee; delete step.assignees; }
    if (s.when) step.when = s.when;
    if (s.notes !== undefined) step.notes = s.notes;
    if (s.conditions || !prev) {
      const c = s.conditions ?? {};
      const kept = (prev?.conditions?.pass ?? []).filter(x => !DRAFT_PASS.includes(x.type))
        .map(x => (x.type === 'review' && prev.review ? { ...prev.review, ...x } : x));
      step.conditions = { before: c.before ?? [], pass: [...(c.pass ?? []), ...kept],
        ...(c.back ? { back: c.back } : {}), ...(prev?.conditions?.trouble ? { trouble: prev.conditions.trouble } : {}) };
    }
    // The typed form would be parsed again on save and override the structured draft.
    if (prev?.text && (s.conditions || s.when || !same(prev.assignee, s.assignee))) delete step.text;
    return step;
  });
  const others = current.flows.filter(f => f.id !== draft.id);
  return { ...(before ?? { emergency: false }), id: draft.id, name: draft.name, steps,
    isDefault: draft.isDefault ?? before?.isDefault ?? !others.some(f => !f.emergency && f.isDefault),
    cardTypes: draft.cardTypes ?? before?.cardTypes ?? [] };
}
export function definitionWith(current, flow) {
  const flows = current.flows.some(f => f.id === flow.id) ? current.flows.map(f => (f.id === flow.id ? flow : f)) : [...current.flows, flow];
  return { mode: 'configured', flows, repositories: current.repositories ?? [], ...(current.typeDefaults ? { typeDefaults: current.typeDefaults } : {}) };
}

// What the agent may draft with: the engine's own vocabulary, nothing it cannot express.
function draftView(step) {
  const c = step.conditions ?? {};
  const fixed = [...new Set([...(c.pass ?? []).filter(x => !DRAFT_PASS.includes(x.type)).map(x => x.type),
    ...['review', 'hooks', 'auto', 'decision', 'actions', 'skills', 'via'].filter(k => step[k] && (!Array.isArray(step[k]) || step[k].length)),
    ...(c.trouble ? ['trouble'] : [])])];
  return { id: step.id, name: step.name, action: step.action, assignee: step.assignee, dependsOn: step.dependsOn ?? [], when: step.when ?? 'always',
    ...(step.notes ? { notes: step.notes } : {}),
    conditions: { before: c.before ?? [], pass: (c.pass ?? []).filter(x => DRAFT_PASS.includes(x.type)), ...(c.back ? { back: c.back } : {}) },
    humanApproval: step.approval?.required === true, ...(fixed.length ? { fixed } : {}) };
}

function namer(context) {
  const roles = new Map((context?.roles ?? []).map(r => [r.id, r.name && r.name !== r.id ? r.name : builtinRoles.get(r.id) ?? r.id]));
  const people = new Map((context?.people ?? []).map(p => [p.id, p.name]));
  return o => {
    if (!o) return null;
    if (o.kind === 'role') return { kind: 'role', id: o.id, name: roles.get(o.id) ?? builtinRoles.get(o.id) ?? o.id };
    if (o.kind === 'person') return { kind: 'person', id: o.id, name: people.get(o.id) ?? o.id };
    return { kind: o.kind, name: WHO_NAMES[o.kind] ?? o.kind };
  };
}

// The structured preview the owner approves: the engine's normalized result with names.
export function buildPreview({ current, saved, flowId, engineOn, context }) {
  const who = namer(context);
  const flow = saved.flows.find(f => f.id === flowId);
  const was = current.flows.find(f => f.id === flowId);
  const stepName = new Map(flow.steps.map(s => [s.id, s.name]));
  const backView = (b, step) => {
    const to = b?.to ?? DEFAULT_BACK.to;
    const target = to === 'prev' ? step.dependsOn?.[0] : to;
    return { to, toName: to === 'prev' ? (stepName.get(target) ? '上一步（' + stepName.get(target) + '）' : '上一步') : stepName.get(to) ?? to,
      max: b ? b.max ?? null : DEFAULT_BACK.max };
  };
  const steps = flow.steps.map(step => {
    const c = step.conditions ?? {};
    const owners = step.assignees?.length ? step.assignees : [step.assignee];
    const view = draftView(step);
    return { id: step.id, name: step.name, action: step.action, when: step.when ?? 'always',
      owner: who(owners[0]), ...(owners.length > 1 ? { owners: owners.map(who) } : {}),
      after: (step.dependsOn ?? []).map(d => ({ id: d, name: stepName.get(d) ?? d })),
      needs: (c.before ?? []).map(x => ({ id: x.id, items: x.items, onMissing: x.onMissing ?? 'block' })),
      handIn: (c.pass ?? []).filter(x => x.type === 'check').map(x => ({ id: x.id, items: x.items, onMissing: x.onMissing ?? 'block' })),
      approvals: (c.pass ?? []).filter(x => x.type === 'approve').map(x => ({ id: x.id, by: x.who.map(who), mode: x.mode,
        ...(x.count ? { count: x.count } : {}), back: backView(x.back, step) })),
      ...(c.back ? { back: backView(c.back, step) } : {}),
      humanApproval: step.approval?.required === true, protected: PROTECT_ACTIONS.has(step.action),
      ...(view.fixed ? { fixed: view.fixed } : {}) };
  });
  const old = new Map((was?.steps ?? []).map(s => [s.id, s]));
  const changed = [];
  for (const s of flow.steps.filter(x => old.has(x.id))) {
    const o = old.get(s.id);
    const fields = ['name', 'action', 'assignee', 'assignees', 'dependsOn', 'when', 'notes', 'approval', 'conditions']
      .filter(k => !same(o[k], s[k]));
    if (fields.length) changed.push({ id: s.id, fields });
  }
  const flowFields = was ? ['name', 'isDefault', 'cardTypes'].filter(k => !same(was[k], flow[k])) : [];
  return {
    flow: { id: flow.id, name: flow.name, isDefault: flow.isDefault, cardTypes: flow.cardTypes, emergency: flow.emergency },
    revision: { from: current.revision, to: current.revision + 1 },
    steps,
    diff: {
      flow: !was ? 'added' : flowFields.length || changed.length || was.steps.length !== flow.steps.length ? 'changed' : 'unchanged',
      ...(flowFields.length ? { flowFields } : {}),
      steps: { added: flow.steps.filter(s => !old.has(s.id)).map(s => s.id), removed: [...old.keys()].filter(k => !stepName.has(k)), changed },
      mode: current.mode === 'configured' ? null : { from: current.mode, to: 'configured' },
      engine: engineOn ? null : { from: false, to: true },
    },
    warnings: (saved.warnings ?? []).map(w => ({ code: w.code ?? null, message: String(w.message ?? '') })).filter(w => w.message),
  };
}

const itemText = i => i.label ?? ITEM_NAMES[i.key] ?? i.key;
const whoText = w => (w.kind === 'role' ? `角色 ${w.name}（${w.id}）` : w.name);
const MODE = { all: '全部同意', any: '任一位同意', count: '位同意' };
// The same preview as plain text, so a chat without widgets can check every part.
export function workflowText(change, status) {
  const p = change?.preview;
  if (!p) return '';
  const d = p.diff;
  const lines = [`流程「${p.flow.name}」（${d.flow === 'added' ? '新增' : d.flow === 'changed' ? '修改' : '沒有變更'}）— ${status}`,
    `流程版本：v${p.revision.from} → v${p.revision.to}` + (d.mode ? '；模式：自動 → 依設定' : '') + (d.engine ? '；流程新版：關 → 開' : '')
      + `；${p.flow.isDefault ? '預設流程' : '非預設流程'}` + (p.flow.cardTypes.length ? `；卡片類型：${p.flow.cardTypes.join('、')}` : '')];
  p.steps.forEach((s, n) => {
    lines.push(`${n + 1}. ${s.name}［${s.action}］${s.when !== 'always' ? '（' + WHEN_NAMES[s.when] + '）' : ''}`);
    lines.push(`   負責：${(s.owners ?? [s.owner]).map(whoText).join('、')}`);
    lines.push(`   前置步驟：${s.after.length ? s.after.map(a => a.name).join('、') : '無'}`);
    for (const x of s.needs) lines.push(`   開始前需要：${x.items.map(itemText).join('、')}`);
    for (const x of s.handIn) lines.push(`   交件：${x.items.map(itemText).join('、')}`);
    for (const a of s.approvals) {
      lines.push(`   核准：${a.by.map(whoText).join('、')}（${a.mode === 'count' ? a.count + ' ' + MODE.count : MODE[a.mode] ?? a.mode}）；`
        + `不同意退回「${a.back.toName}」${a.back.max ? `，最多 ${a.back.max} 次` : '，不限次數'}`);
    }
    if (s.back) lines.push(`   退回：「${s.back.toName}」${s.back.max ? `，最多 ${s.back.max} 次` : ''}`);
    if (s.humanApproval) lines.push(`   受保護：要人同意${s.protected ? '（平台保護，只能在 Aigile 關閉）' : ''}`);
    if (s.fixed) lines.push(`   保留不變：${s.fixed.join('、')}`);
  });
  const list = ids => (ids.length ? ids.join('、') : '無');
  lines.push(`差異：新增步驟 ${list(d.steps.added)}；移除步驟 ${list(d.steps.removed)}；修改步驟 ${list(d.steps.changed.map(c => `${c.id}（${c.fields.join('、')}）`))}`);
  for (const w of p.warnings) lines.push(`提醒：${w.message}`);
  return lines.join('\n');
}

const workflowPath = project => `/api/projects/${encodeURIComponent(project)}/workflow`;

/**
 * Save a previewed draft as the owner through the engine's own route, so its permission,
 * validation, revision and notification rules apply, then turn the new engine on if the
 * preview said so. changeKey lets a retry find the saved change instead of saving twice.
 * The draft is merged again here: at the previewed revision the result is the same.
 */
export async function applyWorkflowDraft({ workflows, actAs, ApiError }, owner, project, { baseRevision, draft, turnOnEngine }, changeKey) {
  const current = await workflows().read(project);
  const flow = compose(current, draft);
  const saved = await actAs(owner, 'PUT', workflowPath(project), { ...definitionWith(current, flow), baseRevision, changeKey });
  if (saved.status >= 300) throw new ApiError(saved.status, saved.body?.error?.code ?? 'WORKFLOW_NOT_APPLIED', 'The workflow was not applied');
  let engineOn = !turnOnEngine || await workflows().v2On(project);
  if (!engineOn) engineOn = (await actAs(owner, 'PUT', `/api/projects/${encodeURIComponent(project)}/flow-v2`, { on: true })).body?.on === true;
  return { revision: saved.body.revision, flowId: flow.id, engineOn };
}

export function chatGPTWorkflows({ db, approvals, allowed, workflows, actAs, select, ApiError }) {
  const path = workflowPath;
  const keyOf = plan => `secretary:${plan.id}:${plan.version}`;
  const actor = async (participant, workspaceId, kind) => {
    const row = await db.get(`SELECT * FROM participants WHERE id = ? AND kind = ? AND status <> 'deleted'`, participant, kind);
    if (!row) return null;
    try {
      return await select(row, workspaceId);
    } catch (error) {
      if (error instanceof ApiError) return null;
      throw error;
    }
  };
  const ownerOf = async ({ owner_id, workspace_id }) => {
    const me = await actor(owner_id, workspace_id, 'human');
    return me?.status === 'active' ? me : null;
  };
  // Every check of the engine as the owner, without saving.
  async function dryRun(owner, current, flow) {
    return actAs(owner, 'PUT', path(current.project) + '?dryRun=1', { ...definitionWith(current, flow), baseRevision: current.revision });
  }
  async function grantOf(plan) {
    const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
    return grant && grant.ai_id === plan.agent_id && grant.owner_id === plan.owner_id && grant.workspace_id === plan.workspace_id
      && hasScope(grant, 'cards.write') && await allowed({ ...grant, project: plan.project });
  }
  const shared = async identity => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
    [{ categories: CATEGORIES, value: true }])).length === 1;

  approvals.define({
    action: WORKFLOW_ACTION,
    categories: CATEGORIES,
    // The connection, delegation, sharing, the owner's rights and the revision previewed are all current.
    async authorize(plan) {
      const identity = { agentId: plan.agent_id, ownerId: plan.owner_id, workspaceId: plan.workspace_id, project: plan.project };
      if (!await grantOf(plan) || !await canSecretary(db, { ...identity, action: PLAN }) || !await shared(identity)) return false;
      const owner = await ownerOf(plan);
      if (!owner) return false;
      const { baseRevision, draft } = JSON.parse(plan.payload);
      const current = await workflows().read(plan.project);
      if (current.revision !== baseRevision) return !!plan.id && await workflows().changeKeyOf(plan.project) === keyOf(plan);
      return (await dryRun(owner, current, compose(current, draft))).status === 200;
    },
    // A retry finds the saved change by key.
    async execute(plan) {
      const owner = await ownerOf(plan);
      if (!owner) throw new ApiError(403, 'FORBIDDEN', 'The owner can no longer apply this workflow');
      return applyWorkflowDraft({ workflows, actAs, ApiError }, owner, plan.project, JSON.parse(plan.payload), keyOf(plan));
    },
    before: plan => ({ revision: JSON.parse(plan.payload).baseRevision }),
    result: receipt => ({ revision: receipt.revision, flowId: receipt.flowId, engineOn: receipt.engineOn }),
  });

  return async (grant, { write }) => {
    const identity = { workspaceId: grant.workspace_id, project: grant.project, ownerId: grant.owner_id, agentId: grant.ai_id };
    const audit = (action, result) => recordSecretaryActivity(db, { ...identity, action, result, basis: 'consent', source: 'unknown' });
    async function current() {
      const agent = await actor(grant.ai_id, grant.workspace_id, 'ai');
      const r = agent && await actAs(agent, 'GET', path(grant.project));
      if (r?.status !== 200) return null;
      const { project, revision, mode, flows, repositories, typeDefaults, flowV2 } = r.body;
      return { project, revision, mode, flows, repositories, typeDefaults, engineOn: flowV2 === true };
    }
    const context = () => workflows().textContext(grant.project, {});

    async function read() {
      const now = await current();
      if (!now) return { error: 'ACCESS_DENIED' };
      const ctx = await context();
      const who = namer(ctx);
      return { project: now.project, revision: now.revision, mode: now.mode, engineOn: now.engineOn,
        flows: now.flows.map(f => ({ id: f.id, name: f.name, isDefault: f.isDefault, emergency: f.emergency, cardTypes: f.cardTypes, steps: f.steps.map(draftView) })),
        roles: ctx.roles.map(r => ({ id: r.id, name: who({ kind: 'role', id: r.id }).name })),
        people: ctx.people.map(p => ({ id: p.id, name: p.name, kind: p.kind, roles: p.roles })),
        next: 'Design or revise one flow with aigile_workflow_preview. Steps name roles or people from this list.' };
    }

    async function preview(args) {
      const now = await current();
      const owner = await ownerOf({ owner_id: grant.owner_id, workspace_id: grant.workspace_id });
      if (!now || !owner) return { error: 'ACCESS_DENIED' };
      const flow = compose(now, args.flow);
      const dry = await dryRun(owner, now, flow);
      if (dry.status === 403) return { error: 'OWNER_CANNOT_APPLY', next: 'The owner cannot change this project\'s workflows in Aigile. Nothing was drafted.' };
      if (dry.status === 409) return { error: 'WORKFLOW_CHANGED', next: 'The workflow changed while previewing. Read it again and preview again.' };
      if (dry.status !== 200) {
        const e = dry.body?.error ?? {};
        return { error: 'INVALID_DRAFT', problems: [String(e.message ?? 'Invalid workflow'), ...(e.problems ?? []).map(p => String(p.message ?? ''))].filter(Boolean),
          next: 'Aigile\'s workflow rules refused this draft. Fix the listed problems and preview again. Protected steps keep their human approval.' };
      }
      // The plan keeps the agent's own draft, never settings it cannot see such as hooks or automation.
      const change = { baseRevision: now.revision, draft: args.flow, turnOnEngine: !now.engineOn,
        preview: buildPreview({ current: now, saved: dry.body, flowId: flow.id, engineOn: now.engineOn, context: await context() }) };
      if (!await canSecretary(db, { ...identity, action: PLAN })) {
        await audit('workflow.draft', 'allowed');
        return { draft: true, applicable: false, reason: 'NOT_DELEGATED', change,
          next: 'This is only a draft. The secretary has no management delegation for workflows here, so it cannot ask to apply it. The owner may apply it in Aigile\'s workflow settings or delegate management first.' };
      }
      return approvals.request(identity, { action: WORKFLOW_ACTION, connection: grant.code_hash, requestId: args.requestId, payload: change, version: args.version });
    }

    // Listed only while the delegation and sharing settings let workflows leave Aigile.
    const tools = write ? [readTool, previewTool] : [readTool];
    return {
      tools: await shared(identity) ? tools : [],
      names: tools.map(t => t.name),
      async call(name, args) {
        const def = tools.find(t => t.name === name);
        if (!def || !fits(args, def.inputSchema)) return null;
        if (!await shared(identity)) {
          await audit(name === readTool.name ? 'workflow.read' : 'workflow.draft', 'refused');
          return { error: 'ACCESS_DENIED' };
        }
        let out;
        if (name === readTool.name) {
          out = await read();
          await audit('workflow.read', out.error ? 'refused' : 'allowed');
        } else out = await preview(args);
        // Recheck before release: a revocation during the call must not release the result.
        if (!await shared(identity)) return { error: 'ACCESS_DENIED' };
        const change = out.change ?? out.current?.change;
        if (!change?.preview) return out;
        const status = out.draft ? '草稿，不能套用' : out.state === 'pending' ? '待專案負責人在 Aigile 核准，尚未套用'
          : out.state === 'completed' ? '已套用' : out.state === 'approved' ? '已核准，尚未套用' : '不能套用，請重新預覽';
        return { ...out, text: workflowText(change, status) };
      },
    };
  };
}
