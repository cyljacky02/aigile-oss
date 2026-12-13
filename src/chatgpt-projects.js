import { filterExternalSharing } from './external-sharing.js';
import { boardRules, explainColumns } from './project-board.js';
import { canSecretary } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { hasScope } from './chatgpt-scope.js';

// A new project with its own board, planned by an external secretary.
//
// The secretary only previews. The workspace's project creation policy, applied
// to the owner's current rights, decides whether the approved plan creates the
// project or files a creation request. Board columns are display columns mapped
// onto the existing system categories; they never carry acceptance or approval
// conditions, which stay with the workflow engine.
export const PROJECT_ACTION = 'project.create';
const BASIS = 'project.plan';
const GOAL_MAX = 40;
const visibilities = ['open', 'review', 'private'];
const inputKeys = ['requestId', 'name', 'goal', 'visibility', 'columns', 'includeInDelegation', 'version'];
const columnKeys = ['name', 'category', 'color'];
const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read', 'cards.write'] }];
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const previewTool = {
  name: 'aigile_preview_project',
  description: 'Preview a new Aigile project with its name, goal and board columns for the owner. Nothing is created and this is not approval. '
    + 'Each column is a display name mapped to one system category (' + boardRules.categories.join(', ') + '); several columns may share a category, '
    + 'for example "開發中" and "等 QA" both as 進行中. Keep 待處理, 進行中 and 已完成. Columns never hold acceptance or approval conditions; those belong to the workflow. '
    + 'Ask the owner whether the new project joins this secretary\'s delegation and pass includeInDelegation. '
    + 'If problems are returned, explain each to the owner, fix the plan and preview again. The returned mode says whether approval creates the project '
    + 'or only files a creation request for a workspace admin. Reuse requestId unchanged on retries; to revise, send the current version. '
    + 'Show the change and reviewUrl to the owner, then continue with aigile_resume_approval after the owner decides in Aigile.',
  inputSchema: { type: 'object', properties: {
    requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
    name: { type: 'string', minLength: 1, maxLength: 20, description: 'Project name, no commas or line breaks.' },
    goal: { type: 'string', maxLength: GOAL_MAX, description: 'Project goal, saved as the project description.' },
    visibility: { type: 'string', enum: visibilities, description: 'Defaults to review.' },
    columns: { type: 'array', minItems: boardRules.limits.min, maxItems: boardRules.limits.max, items: { type: 'object', properties: {
      name: { type: 'string', minLength: 1, maxLength: boardRules.limits.name },
      category: { type: 'string', enum: boardRules.categories },
      color: { type: 'string', enum: boardRules.colors } }, required: ['name', 'category'], additionalProperties: false } },
    includeInDelegation: { type: 'boolean', description: 'Whether this secretary may work in the new project. Ask the owner.' },
    version: { type: 'integer', minimum: 1 },
  }, required: ['requestId', 'name', 'columns', 'includeInDelegation'], additionalProperties: false },
  annotations, securitySchemes, _meta: { securitySchemes },
};
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
// app_settings key prefix: the secretary to delegate a requested project to once an admin approves it.
export const REQUEST_DELEGATION = 'secretary-request:';

/**
 * The project step of a build plan, independent of how it is approved.
 *   preview(identity, input) → { step } | { problems } | { denied: true }
 *   authorize(identity, step) → whether the step may run now, with current rights
 *   apply(identity, step, key) → receipt; idempotent per key, so a resend or a resumed
 *     interruption never creates a second project, board or creation request.
 * identity: { workspaceId, ownerId, agentId, project } where project is the delegated
 * project whose secretary delegation allows planning projects.
 */
export function projectBuilder({ db, creationMode, checkName, createProject, submitRequest }) {
  const marker = key => 'secretary-build:' + key;
  const grantOf = async agentId => {
    try { return JSON.parse((await db.get('SELECT value FROM app_settings WHERE key = ?', 'grants:' + agentId))?.value ?? 'null'); }
    catch { return null; }
  };
  // A standing choice to include future projects wins. A request delegates nothing until an
  // admin approves it; then the owner's choice applies to the project the approval creates.
  async function delegationOf(identity, mode, include) {
    if ((await grantOf(identity.agentId))?.includeFuture === true) return 'future';
    if (!include) return 'excluded';
    return mode === 'create' ? 'included' : 'on_approval';
  }
  async function basis(identity) {
    if (!await canSecretary(db, { ...identity, action: BASIS })) return null;
    return creationMode(identity);
  }

  async function preview(identity, input, { known = false } = {}) {
    const mode = await basis(identity);
    if (!mode) return { denied: true };
    const problems = [];
    const note = (field, message) => problems.push({ field, message });
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const nameProblem = await checkName(identity, input.name, mode, { known });
    if (nameProblem) note('name', nameProblem);
    const goal = input.goal === undefined ? '' : typeof input.goal === 'string' ? input.goal.trim() : null;
    if (goal === null || [...goal].length > GOAL_MAX) note('goal', `專案目標最多 ${GOAL_MAX} 字，存為專案描述`);
    const visibility = input.visibility ?? 'review';
    if (!visibilities.includes(visibility)) note('visibility', '可見度須為 open、review 或 private');
    if (typeof input.includeInDelegation !== 'boolean') note('includeInDelegation', '請向所屬人類確認新專案是否納入祕書委託');
    let columns = [];
    if (input.columns === undefined) note('columns', '請指定看板欄位');
    else {
      if (Array.isArray(input.columns)) input.columns.forEach((column, i) => {
        if (record(column) && Object.keys(column).some(k => !columnKeys.includes(k))) {
          note(`columns[${i}]`, '看板欄位只對應系統類別，不能附帶驗收、審查或核准條件；這些由工作流程設定，這次不會變更');
        }
      });
      const explained = explainColumns(input.columns);
      columns = explained.columns;
      problems.push(...explained.problems);
    }
    if (problems.length) return { problems };
    const includeInDelegation = input.includeInDelegation;
    return { step: { mode, name, goal, visibility, columns, includeInDelegation,
      delegation: await delegationOf(identity, mode, includeInDelegation), workflow: 'unchanged' } };
  }

  async function authorize(identity, step) {
    return await basis(identity) === step.mode
      && await delegationOf(identity, step.mode, step.includeInDelegation) === step.delegation;
  }

  // Joins the agent to the new project only if its delegation did not change meanwhile.
  async function include(identity, project) {
    const row = await db.get('SELECT value FROM app_settings WHERE key = ?', 'grants:' + identity.agentId);
    const grant = row && JSON.parse(row.value);
    if (!Array.isArray(grant?.projects)) return [];
    const next = JSON.stringify({ ...grant, projects: [...grant.projects, project] });
    return [
      ['UPDATE app_settings SET value = ? WHERE key = ? AND value = ?', [next, 'grants:' + identity.agentId, row.value]],
      [`UPDATE participants SET projects = CASE WHEN projects = '' THEN ? ELSE projects || ',' || ? END
        WHERE id = ? AND ',' || projects || ',' NOT LIKE ? AND EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)`,
      [project, project, identity.agentId, `%,${project},%`, 'grants:' + identity.agentId, next]],
    ];
  }

  async function apply(identity, step, key) {
    if (step.mode === 'request') {
      const filed = await submitRequest(identity, { requestId: 'secretary-' + key, name: step.name, reason: step.goal,
        visibility: step.visibility, statuses: step.columns });
      if (step.delegation === 'on_approval') {
        await db.run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', REQUEST_DELEGATION + filed.id,
          JSON.stringify({ agentId: identity.agentId, ownerId: identity.ownerId, workspaceId: identity.workspaceId }));
      }
      return { mode: 'request', creationRequestId: filed.id, status: filed.status };
    }
    let done = await db.get('SELECT value FROM app_settings WHERE key = ?', marker(key));
    if (!done) {
      await createProject(identity, { name: step.name, visibility: step.visibility, statuses: step.columns }, async id => [
        ['INSERT INTO app_settings (key, value) VALUES (?, ?)', [marker(key), JSON.stringify({ projectId: id })]],
        ...(step.goal ? [['INSERT INTO project_descriptions (project, description) VALUES (?, ?)', [id, step.goal]]] : []),
        ...(step.delegation === 'included' ? await include(identity, id) : []),
      ]);
      done = await db.get('SELECT value FROM app_settings WHERE key = ?', marker(key));
    }
    const { projectId } = JSON.parse(done.value);
    const grant = await grantOf(identity.agentId);
    return { mode: 'create', projectId, delegated: Array.isArray(grant?.projects) && grant.projects.includes(projectId) };
  }
  return { preview, authorize, apply };
}

const shown = receipt => receipt.mode === 'request'
  ? { mode: 'request', creationRequestId: receipt.creationRequestId, status: receipt.status }
  // A project the owner kept out of the delegation is not named to the secretary.
  : { mode: 'create', projectId: receipt.delegated ? receipt.projectId : null, delegated: receipt.delegated };

/** ChatGPT tools for the project step, approved through the shared secretary approvals. */
export function chatGPTProjects({ db, approvals, allowed, builder }) {
  const identityOf = plan => ({ workspaceId: plan.workspace_id, project: plan.project, ownerId: plan.owner_id, agentId: plan.agent_id });
  approvals.define({
    action: PROJECT_ACTION,
    // The created project is part of the plan from the moment it exists, also when an
    // administrator created it from the filed request, and whether or not it is archived later.
    receiptSources: async receipt => receipt.mode === 'create' ? [receipt.projectId]
      : [(await db.get('SELECT project_id FROM project_creation_requests WHERE id = ?', receipt.creationRequestId))?.project_id],
    async authorize(plan) {
      const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
      if (!grant || grant.ai_id !== plan.agent_id || grant.owner_id !== plan.owner_id || grant.workspace_id !== plan.workspace_id
        || !hasScope(grant, 'cards.write') || !await allowed({ ...grant, project: plan.project })) return false;
      return builder.authorize(identityOf(plan), JSON.parse(plan.payload));
    },
    execute: plan => builder.apply(identityOf(plan), JSON.parse(plan.payload), plan.id),
    result: shown,
  });

  return grant => {
    const identity = { workspaceId: grant.workspace_id, project: grant.project, ownerId: grant.owner_id, agentId: grant.ai_id };
    const connection = grant.code_hash;
    const share = async value => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
      [{ categories: ['projects'], value }]))[0];
    const refuse = (result, error, next) => recordSecretaryActivity(db, { ...identity, action: PROJECT_ACTION, result })
      .then(() => ({ error, next }));
    async function run(args) {
      if (!record(args) || Object.keys(args).some(k => !inputKeys.includes(k)) || typeof args.requestId !== 'string'
        || !/^[\w-]{1,80}$/.test(args.requestId) || (args.version !== undefined && !Number.isSafeInteger(args.version))) return null;
      // A retry of a plan already made under this requestId may name the project it created.
      const known = !!await db.get(`SELECT 1 FROM secretary_approvals WHERE agent_id = ? AND action = ? AND request_id = ?
        AND state IN ('executing', 'completed')`, identity.agentId, PROJECT_ACTION, args.requestId);
      const out = await builder.preview(identity, args, { known });
      if (out.denied) return refuse('refused', 'ACCESS_DENIED', 'The owner or the secretary cannot create or request projects now.');
      if (out.problems) {
        await recordSecretaryActivity(db, { ...identity, action: PROJECT_ACTION, result: 'failed' });
        return { error: 'INVALID_PLAN', problems: out.problems, rules: { ...boardRules, goalMax: GOAL_MAX },
          next: 'Nothing was created. Explain each problem to the owner, fix the plan and preview again.' };
      }
      return approvals.request(identity, { action: PROJECT_ACTION, connection, requestId: args.requestId,
        payload: out.step, version: args.version });
    }
    return {
      tools: [previewTool],
      async call(name, args) {
        if (name !== previewTool.name) return null;
        if (!await share(true)) return { error: 'ACCESS_DENIED' };
        const out = await run(args);
        return out && ((await share(out)) ?? { error: 'ACCESS_DENIED' });
      },
    };
  };
}
