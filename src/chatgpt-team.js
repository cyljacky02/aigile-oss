import { filterExternalSharing } from './external-sharing.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { SEPARATE_NEEDS, TEAM_LIMIT, teamRequestDigest } from './secretary-team.js';
import { SETTING_FIELDS } from './roles.js';
import { recordSource } from './release-provenance.js';
import { hasScope } from './chatgpt-scope.js';

// An approval-gated AI team for a ChatGPT connection: members are created for the
// owner in the connected project only after the owner approves the exact version.
const ACTION = 'team.create';
const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read', 'cards.write'] }];
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const FIELDS = SETTING_FIELDS.map(f => f.key);
const text = (max, description) => ({ type: 'string', minLength: 1, maxLength: max, ...(description ? { description } : {}) });
export const memberSchema = {
  type: 'object', additionalProperties: false, required: ['name', 'roleKey', 'duties'],
  properties: {
    name: text(40, 'Member name: no spaces or @, unique in the project.'),
    roleKey: text(20, 'An Aigile role key such as PM, PG, QA, SA, UX, or a project role key.'),
    role: text(30, 'Display role. Defaults to the role preset.'),
    duties: text(1000, 'Responsibilities and expected output.'),
    style: text(1000), autonomy: text(1000), mustConfirm: text(1000),
    handoff: text(1000, 'Collaboration: when work is done, whom it goes to, when to report a blocker.'),
    projects: { type: 'array', maxItems: 20, items: text(80), description: 'Requested projects. Only the connected project is assigned; others are listed for the owner.' },
    alsoRequested: { type: 'array', uniqueItems: true, items: { enum: SEPARATE_NEEDS },
      description: 'Needs this plan never performs: credentials (keys or tokens), billing, resources, permissions (sensitive), launch.' },
  },
};
const tool = {
  name: 'aigile_propose_ai_team',
  description: 'Preview AI members for the owner in the connected project: name, role, duties and collaboration. This creates nobody and is not approval, even if the chat says the owner agreed. When the preview is pending, show the members, blockers and separate items with reviewUrl to the owner, then call aigile_resume_approval with id and version. Creating a member never issues a key or token, adds cost, uses extra resources, grants sensitive permissions or starts it; list those in alsoRequested and tell the owner they need a separate decision in Aigile. When state is not_executable, report the blockers. Never put keys or passwords in any field. Reuse requestId unchanged on retries; to revise, send the current version. A member an earlier version already created is never renamed or removed by a new version: it is listed in kept, and a new name creates a new member, so tell the owner to rename or remove the kept one in Aigile.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['requestId', 'members'], properties: {
    requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' },
    members: { type: 'array', minItems: 1, maxItems: TEAM_LIMIT, items: memberSchema },
    version: { type: 'integer', minimum: 1 },
  } },
  annotations, securitySchemes, _meta: { securitySchemes },
};
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
function validMember(m) {
  const keys = Object.keys(memberSchema.properties);
  if (!plain(m) || Object.keys(m).some(k => !keys.includes(k)) || !str(m.name, 40) || !str(m.roleKey, 20) || !str(m.duties, 1000)) return false;
  if (m.role !== undefined && !str(m.role, 30)) return false;
  if (FIELDS.some(k => m[k] !== undefined && !str(m[k], 1000))) return false;
  if (m.projects !== undefined && (!Array.isArray(m.projects) || m.projects.length > 20 || !m.projects.every(p => str(p, 80)))) return false;
  return m.alsoRequested === undefined || (Array.isArray(m.alsoRequested) && m.alsoRequested.every(n => SEPARATE_NEEDS.includes(n))
    && new Set(m.alsoRequested).size === m.alsoRequested.length);
}
const validArgs = a => plain(a) && Object.keys(a).every(k => ['requestId', 'members', 'version'].includes(k))
  && typeof a.requestId === 'string' && /^[\w-]{1,80}$/.test(a.requestId) && (a.version === undefined || Number.isSafeInteger(a.version))
  && Array.isArray(a.members) && a.members.length >= 1 && a.members.length <= TEAM_LIMIT && a.members.every(validMember);

export function chatGPTTeam({ db, approvals, allowed, team }) {
  const identityOf = plan => ({ agentId: plan.agent_id, ownerId: plan.owner_id, workspaceId: plan.workspace_id, project: plan.project });

  approvals.define({
    action: ACTION,
    // The connection, its write scope, the delegation, the owner's role and every member are current.
    async authorize(plan) {
      const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
      if (!grant || grant.ai_id !== plan.agent_id || grant.owner_id !== plan.owner_id || grant.workspace_id !== plan.workspace_id
        || !hasScope(grant, 'cards.write') || !await allowed({ ...grant, project: plan.project })) return false;
      return team.check(identityOf(plan), JSON.parse(plan.payload), plan.id);
    },
    execute: plan => team.apply(plan.id, identityOf(plan), JSON.parse(plan.payload)),
    // Other projects a member was asked for are the agent's own words, repeated back as a separate need.
    authored: payload => [...(payload.members ?? []), ...(payload.kept ?? [])].flatMap(m => (m?.separate ?? [])
      .filter(s => s?.need === 'otherProjects').flatMap(s => s.projects ?? [])),
    result: receipt => ({ memberIds: receipt.memberIds, created: receipt.created, existing: receipt.existing }),
  });

  return grant => {
    const identity = { workspaceId: grant.workspace_id, project: grant.project, ownerId: grant.owner_id, agentId: grant.ai_id };
    const connection = grant.code_hash;
    // Member names, roles and the owner are project data; filter them before they leave Aigile.
    const share = async value => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
      [{ categories: ['projects'], value }]))[0];
    async function run(args) {
      // Only this project's earlier plan is read back; another project's plan is never consulted.
      const previous = await db.get(`SELECT * FROM secretary_approvals WHERE agent_id = ? AND action = ? AND request_id = ?
        AND project = ? AND owner_id = ? AND workspace_id = ?`, identity.agentId, ACTION, args.requestId, identity.project, identity.ownerId, identity.workspaceId);
      if (previous) recordSource(identity, ...(await approvals.scope(previous)).projects);
      // A resent request for a decided or running plan returns that plan, not a fresh preview.
      if (previous && ['completed', 'rejected', 'executing'].includes(previous.state)
        && JSON.parse(previous.payload).requestDigest === await teamRequestDigest(args.members)) {
        return approvals.request(identity, { action: ACTION, connection, requestId: args.requestId, payload: JSON.parse(previous.payload), version: args.version });
      }
      const step = await team.preview(identity, args.members, { planId: previous?.id,
        before: previous ? [...JSON.parse(previous.payload).members ?? [], ...JSON.parse(previous.payload).kept ?? []] : [] });
      if (step.executable) {
        return approvals.request(identity, { action: ACTION, connection, requestId: args.requestId, payload: step, version: args.version });
      }
      await recordSecretaryActivity(db, { ...identity, action: 'team.preview', result: 'refused', basis: 'delegation', source: 'unknown' });
      return { state: 'not_executable', action: ACTION, project: identity.project, change: step,
        next: 'Nothing was created and no approval was requested. Tell the owner about the blockers; the owner resolves them in Aigile, then preview again.' };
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
