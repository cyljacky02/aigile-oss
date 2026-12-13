import { CARD_LIMITS } from './cards.js';
import { filterExternalSharing } from './external-sharing.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { SEPARATE_NEEDS, TEAM_LIMIT } from './secretary-team.js';
import { BUILD_ACTION } from './secretary-build.js';
import { memberSchema } from './chatgpt-team.js';
import { flowSchema, fits, workflowText } from './chatgpt-workflows.js';
import { hasScope } from './chatgpt-scope.js';
import { recordSource } from './release-provenance.js';

// One request, one build plan for a ChatGPT connection. The owner decides each
// version in Aigile; a later round continues the same build where it stopped.
const CATEGORIES = ['projects', 'cards'];
const CARD_LIMIT = 20;
const PROJECT_KEYS = ['name', 'goal', 'visibility', 'columns', 'includeInDelegation'];
const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read', 'cards.write'] }];
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const text = (max, description) => ({ type: 'string', minLength: 1, maxLength: max, ...(description ? { description } : {}) });
const key = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,40}$' };

// The workflow draft names planned members and the owner instead of participant ids.
const ref = (kinds, description) => ({ type: 'object', additionalProperties: false, required: ['kind'], description,
  properties: { kind: { enum: kinds }, id: text(40, 'A role key for role; a planned member\'s name for member.') } });
const buildFlowSchema = (() => {
  const schema = structuredClone(flowSchema);
  const step = schema.properties.steps.items;
  step.properties.assignee = ref(['role', 'member', 'owner'], 'Who does the step: a role, a member planned in this build, or the owner.');
  step.properties.conditions.properties.pass.items.properties.who.items = ref(['role', 'member', 'owner', 'lead', 'requester']);
  return schema;
})();
const { projects: _projects, ...memberProps } = memberSchema.properties;
const inputSchema = { type: 'object', additionalProperties: false, required: ['requestId', 'project'], properties: {
  requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$', description: 'Stable for this build. Reuse it unchanged to resend, revise or continue.' },
  version: { type: 'integer', minimum: 1, description: 'The current version when revising a pending plan.' },
  project: { type: 'object', additionalProperties: false, required: ['name', 'columns', 'includeInDelegation'],
    description: 'The new project and its board, as for aigile_preview_project.', properties: {
      name: { type: 'string', minLength: 1, maxLength: 20 }, goal: { type: 'string', maxLength: 40 },
      visibility: { enum: ['open', 'review', 'private'] },
      columns: { type: 'array', minItems: 3, maxItems: 12, items: { type: 'object', additionalProperties: false, required: ['name', 'category'],
        properties: { name: { type: 'string' }, category: { type: 'string' }, color: { type: 'string' } } } },
      includeInDelegation: { type: 'boolean', description: 'Whether this secretary may work in the new project. Ask the owner.' } } },
  members: { type: 'array', maxItems: TEAM_LIMIT, items: { ...memberSchema, properties: memberProps },
    description: 'AI members to create in the new project. Creating one never issues a key, adds cost, uses extra resources, grants sensitive permissions or launches it; list those in alsoRequested.' },
  workflow: { ...buildFlowSchema, description: 'One workflow for the new project, as for aigile_workflow_preview, naming roles, planned members or the owner.' },
  cards: { type: 'array', maxItems: CARD_LIMIT, description: 'First cards. With an assignee the card is new work dispatched to the owner or a planned member.',
    items: { type: 'object', additionalProperties: false, required: ['key', 'title'], properties: {
      key: { ...key, description: 'Stable per card, so a resend never creates it twice.' },
      title: text(CARD_LIMITS.title), reason: text(CARD_LIMITS.reason), next: text(CARD_LIMITS.next), criteria: text(CARD_LIMITS.criteria),
      assignee: { type: 'object', additionalProperties: false, required: ['kind'],
        properties: { kind: { enum: ['owner', 'member'] }, id: text(40, 'The planned member\'s name.') } } } } },
  alsoRequested: { type: 'array', items: { enum: SEPARATE_NEEDS },
    description: 'Needs of the whole build this plan never performs: credentials, billing, resources, permissions, launch.' },
} };
const tool = {
  name: 'aigile_build_project',
  description: 'Turn one request into a new Aigile project in one plan: the project and its board columns, AI members, one workflow, '
    + 'and first cards, optionally dispatched to the owner or a planned member. This previews only and is not approval, even if the chat says the owner agreed. '
    + 'Every item is classified: executable (the owner\'s one decision covers it), needs_approval (another decision is required, such as a workspace admin\'s review '
    + 'or a key, fee, resource, sensitive permission or launch the owner decides separately in Aigile; this plan never performs those), not_executable (with reasons), '
    + 'or done (it already exists). Show the text, items, dependencies, costs and reviewUrl to the owner. To change any item, send the whole revised plan with the '
    + 'current version; the earlier version can no longer be approved. After the owner decides in Aigile, call aigile_resume_approval with id and version: only '
    + 'executable items whose prerequisites exist run; dependents of a refused or failed item do not. Reuse requestId unchanged to resend or to continue later; '
    + 'nothing already built is created again.',
  inputSchema, annotations, securitySchemes, _meta: { securitySchemes },
};

const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
function validArgs(args) {
  if (!plain(args) || !plain(args.project) || Object.keys(args.project).some(k => !PROJECT_KEYS.includes(k))) return false;
  const { project: _p, ...rest } = args;
  const schema = { ...inputSchema, required: ['requestId'], properties: { ...inputSchema.properties } };
  delete schema.properties.project;
  if (!fits(rest, schema)) return false;
  const keys = (args.cards ?? []).map(c => c.key);
  return new Set(keys).size === keys.length;
}

const STATE = { executable: '可執行', needs_approval: '待另外核准', not_executable: '不可執行', done: '已完成' };
const KIND = { project: '專案與看板', member: 'AI 成員', authorization: '另需授權', workflow: '工作流程', card: '卡片', dispatch: '派工' };
const NEED = { credentials: '金鑰或 Token', billing: '費用', resources: '額外資源', permissions: '敏感權限', launch: '啟動執行環境' };
const RESULT = { created: '已建立', existing: '已存在，未重建', requested: '已提交建案申請', skipped: '未執行', blocked: '前置未完成，未執行',
  refused: '權限不足，未執行', failed: '失敗' };
function itemLine(item, byKey) {
  const c = item.change ?? {};
  const label = item.kind === 'project' ? `「${c.name}」` + (c.columns ? `（看板：${c.columns.map(x => x.name + '→' + x.category).join('、')}）` : '')
    : item.kind === 'member' ? `「${c.name ?? '（已隱藏）'}」${c.role ? ' · ' + c.role : ''}`
      : item.kind === 'authorization' ? `${c.member ? '「' + c.member + '」的' : '整體'}${NEED[c.need] ?? c.need}，本次不會執行`
        : item.kind === 'workflow' ? `「${c.name}」`
          : `「${c.title}」` + (c.assignee ? ` 給 ${c.assignee.name}` : '');
  const deps = item.dependsOn.length ? `；依賴：${item.dependsOn.map(d => byKey.get(d)?.label ?? d).join('、')}` : '';
  const why = item.reasons.length ? `；原因：${item.reasons.map(r => r.code + (r.item ? `(${r.item})` : '') + (r.message ? `: ${r.message}` : '')).join('、')}` : '';
  return `[${STATE[item.state]}] ${KIND[item.kind]}${label}${deps}${why}`;
}
/** The plan as plain text, so a chat without widgets can check every item. */
export function buildText(change, status, result) {
  const byKey = new Map(change.items.map(i => [i.key, { label: KIND[i.kind] + (i.change?.name ? `「${i.change.name}」` : i.change?.title ? `「${i.change.title}」` : '') }]));
  const s = change.summary;
  const lines = [`一次建置「${change.projectName}」— ${status}`,
    `可執行 ${s.executable} 項、待另外核准 ${s.needsApproval} 項、不可執行 ${s.notExecutable} 項、已完成 ${s.done} 項`];
  change.items.forEach((item, n) => {
    lines.push(`${n + 1}. ${itemLine(item, byKey)}`);
    const r = result?.items?.find(x => x.key === item.key);
    if (r) lines.push(`   結果：${RESULT[r.result] ?? r.result}${r.ref?.cardId ? ' ' + r.ref.cardId : ''}${r.code ? '（' + r.code + '）' : ''}`);
    if (item.kind === 'workflow' && item.change.preview) lines.push(...workflowText(item.change, STATE[item.state]).split('\n').map(l => '   ' + l));
  });
  lines.push(`費用與資源：不發 Token、不啟動、不使用付費資源；另需你決定的授權 ${change.costs.separateDecisions} 項。`);
  return lines.join('\n');
}
const STATUS = { pending: '待你在 Aigile 確認', approved: '已核准，尚未執行', executing: '執行中', completed: '本輪已執行',
  rejected: '已拒絕', expired: '已過期，請重新預覽', invalidated: '已失效，請重新預覽' };

export function chatGPTBuild({ db, approvals, allowed, builder, sha256 }) {
  const identityOf = plan => ({ agentId: plan.agent_id, ownerId: plan.owner_id, workspaceId: plan.workspace_id, project: plan.project });
  approvals.define({
    action: BUILD_ACTION,
    categories: CATEGORIES,
    // Later rounds and the receipt carry the built project's name, workflow and cards; the
    // built project stays part of every round, archived or not.
    sources: payload => [payload.builtProject, ...(payload.items ?? []).map(i => i?.ref?.projectId)],
    receiptSources: async (receipt, plan) => [receipt.projectId, ...(receipt.items ?? []).map(i => i?.ref?.projectId),
      ...(plan && receipt.build ? [await builder.projectOf(identityOf(plan), receipt.build)] : [])],
    // The connection, its write scope and the owner are current; each item rechecks its own rights when it runs.
    async authorize(plan) {
      const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
      if (!grant || grant.ai_id !== plan.agent_id || grant.owner_id !== plan.owner_id || grant.workspace_id !== plan.workspace_id
        || !hasScope(grant, 'cards.write') || !await allowed({ ...grant, project: plan.project })) return false;
      return builder.check(identityOf(plan), JSON.parse(plan.payload));
    },
    execute: plan => builder.execute(identityOf(plan), JSON.parse(plan.payload), plan.id),
    result: receipt => receipt,
  });

  return grant => {
    const identity = { workspaceId: grant.workspace_id, project: grant.project, ownerId: grant.owner_id, agentId: grant.ai_id };
    const connection = grant.code_hash;
    const share = async value => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
      [{ categories: CATEGORIES, value }]))[0];
    async function run(args) {
      // One build per request: its id keys every write, across versions and rounds.
      const build = (await sha256(identity.agentId + '\n' + args.requestId)).slice(0, 32);
      const base = 'b' + (await sha256(args.requestId)).slice(0, 40);
      // Once the build made a project, everything about this build is that project's data.
      const builtProject = await builder.projectOf(identity, build);
      if (builtProject) recordSource(identity, builtProject);
      const rounds = await db.all(`SELECT * FROM secretary_approvals WHERE agent_id = ? AND action = ? AND request_id LIKE ?
        ORDER BY created_at DESC`, identity.agentId, BUILD_ACTION, base + '-%');
      const latest = rounds[0];
      const round = latest ? Number(latest.request_id.slice(base.length + 1)) : 1;
      if (latest?.state === 'executing') {
        return approvals.request(identity, { action: BUILD_ACTION, connection, requestId: latest.request_id, payload: JSON.parse(latest.payload) });
      }
      const change = await builder.preview(identity, args, { build });
      if (!change.summary.executable) {
        const finished = latest?.state === 'completed';
        // A resend after the build ran is a duplicate, not a refusal.
        await recordSecretaryActivity(db, { ...identity, action: 'build.preview', result: finished ? 'duplicate' : 'refused', basis: 'delegation' });
        return { state: finished ? 'nothing_to_confirm' : 'not_executable', action: BUILD_ACTION, change,
          ...(latest ? { lastRound: { id: latest.id, version: latest.version, state: latest.state } } : {}),
          text: buildText(change, finished ? '目前沒有可確認的項目' : '不可執行，沒有送出核准'),
          next: 'Nothing new was created and no approval was requested. Report each item with its state and reasons. Items waiting for another '
            + 'decision continue after that decision: preview again with the same requestId then.' };
      }
      const next = latest?.state === 'completed' ? round + 1 : round;
      const out = await approvals.request(identity, { action: BUILD_ACTION, connection, requestId: base + '-' + next,
        payload: { ...change, round: next, ...(builtProject ? { builtProject } : {}) }, version: next === round ? args.version : undefined });
      const plan = out.change ? out : out.current;
      return plan ? { ...out, text: buildText(plan.change, STATUS[plan.state] ?? plan.state, plan.result) } : out;
    }
    return {
      tools: [tool],
      async call(name, args) {
        if (name !== tool.name) return null;
        if (!await share(true)) return { error: 'ACCESS_DENIED' };
        if (!validArgs(args)) return null;
        const out = await run(args);
        return (await share(out)) ?? { error: 'ACCESS_DENIED' };
      },
    };
  };
}
