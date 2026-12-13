// Plan and create AI members for a secretary's owner in one project.
//
// A member is an identity with a role, duties and collaboration notes. Creating it
// issues no token, starts nothing, connects no paid model, uses no extra resource
// and grants no permission beyond ordinary membership. Those needs are listed as
// separate items for the owner to decide in Aigile; this module never performs them.
//
// preview() returns one structured plan step; apply() is idempotent per plan id, so
// a retry after a crash or a later plan version reuses members that already exist.
import { ROLES, SETTING_FIELDS } from './roles.js';
import { canSecretary } from './secretary-authz.js';

export const TEAM_ACTION = 'team.plan';
export const SEPARATE_NEEDS = ['credentials', 'billing', 'resources', 'permissions', 'launch'];
export const TEAM_LIMIT = 10;
const FIELDS = SETTING_FIELDS.map(f => f.key);
const TEXT = ['name', 'role', ...FIELDS];
const ROLE_MAX = 30, SETTING_MAX = 1000;

const digest = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');

/** The participant id a plan uses for one member name. Stable across retries and versions of the plan. */
export const plannedMemberId = async (planId, name) => 'p_' + (await digest(planId + '\n' + name)).slice(0, 24);

/** A digest of the members as requested, so a resent request can be matched to a finished plan. */
export const teamRequestDigest = members => digest(JSON.stringify(members));

/**
 * deps (all server-side, never from the caller):
 *   ownerOf(identity) → the owner's session for the workspace, or null
 *   projectName(project) → display name
 *   projectRoles(project) → enabled project role definitions [{ key, role, duties, ... }]
 *   ownerReadOnly(ownerId, project) → boolean
 *   validName(name) → boolean; nameFree(name, project, exceptId) → boolean
 *   findSecret(text) → non-null when the text holds a credential
 *   createMember(owner, body, id) → creates the AI member without a token
 *   memberOf(id) → participant row or null
 */
export function secretaryTeam({ db, ownerOf, projectName, projectRoles, ownerReadOnly, validName, nameFree, findSecret, createMember, memberOf, ApiError }) {
  const authorized = identity => canSecretary(db, { ...identity, action: TEAM_ACTION });

  async function member(input, { project, roles, planId, ownerId, seen }) {
    const out = { name: typeof input.name === 'string' ? input.name.trim() : '' };
    for (const key of TEXT) {
      if (typeof input[key] === 'string' && await findSecret(input[key])) {
        // Never echo or store text that carries a credential, not even the name.
        return { name: key === 'name' ? null : out.name, state: 'blocked', blockers: [{ code: 'SECRET_IN_TEXT' }], separate: [] };
      }
    }
    const blockers = [];
    const preset = ROLES.find(r => r.key === input.roleKey) || roles.find(r => r.key === input.roleKey);
    if (!preset) blockers.push({ code: 'ROLE_NOT_DEFINED', roleKey: String(input.roleKey ?? '') });
    out.roleKey = String(input.roleKey ?? '');
    out.role = String(input.role ?? preset?.role ?? '').trim();
    if (preset && (!out.role || out.role.length > ROLE_MAX)) blockers.push({ code: 'FIELD_INVALID', field: 'role' });
    for (const key of FIELDS) {
      out[key] = String(input[key] ?? preset?.[key] ?? '').trim();
      if (preset && (!out[key] || out[key].length > SETTING_MAX)) blockers.push({ code: 'FIELD_INVALID', field: key });
    }
    out.projects = [project];
    const separate = SEPARATE_NEEDS.filter(need => input.alsoRequested?.includes(need)).map(need => ({ need }));
    const others = [...new Set(input.projects ?? [])].filter(p => p !== project);
    if (others.length) separate.push({ need: 'otherProjects', projects: others });
    const id = planId && await plannedMemberId(planId, out.name);
    const existing = id && await memberOf(id);
    if (existing && existing.owner_id === ownerId) return { ...out, state: 'created', memberId: id, blockers: [], separate };
    if (!validName(out.name)) blockers.unshift({ code: 'NAME_INVALID' });
    else if (seen.has(out.name)) blockers.unshift({ code: 'NAME_DUPLICATE' });
    else if (!await nameFree(out.name, project, id || null)) blockers.unshift({ code: 'NAME_TAKEN' });
    seen.add(out.name);
    return { ...out, state: blockers.length ? 'blocked' : 'executable', blockers, separate };
  }

  /**
   * One plan step for the members as requested. identity: { workspaceId, project, ownerId, agentId }.
   * planId marks members an earlier run of the same plan already created.
   */
  async function preview(identity, members, { planId, before = [] } = {}) {
    const { project, ownerId } = identity;
    const owner = await ownerOf(identity);
    const blockers = [];
    if (!owner) blockers.push({ code: 'OWNER_UNAVAILABLE' });
    else if (await ownerReadOnly(ownerId, project)) blockers.push({ code: 'OWNER_READ_ONLY' });
    if (!await authorized(identity)) blockers.push({ code: 'TEAM_DELEGATION_REQUIRED' });
    const context = { project, planId, ownerId, roles: await projectRoles(project), seen: new Set() };
    const out = [];
    for (const input of members) out.push(await member(input, context));
    const create = blockers.length ? 0 : out.filter(m => m.state === 'executable').length;
    // Members an earlier version of this plan already created and this version no longer names.
    // They are never renamed or removed here; the owner changes them in My AI.
    const kept = [];
    for (const name of new Set(before.map(m => m?.name).filter(n => typeof n === 'string' && !out.some(m => m.name === n)))) {
      const memberId = planId && await plannedMemberId(planId, name);
      const row = memberId && await memberOf(memberId);
      if (row && row.owner_id === ownerId && row.status !== 'deleted') kept.push({ name: row.name, memberId });
    }
    return {
      step: 'ai-team', action: 'team.create',
      owner: { participantId: ownerId, name: owner?.name ?? '' },
      project: { id: project, name: await projectName(project) },
      members: out, kept, blockers,
      executable: !blockers.length && out.some(m => ['executable', 'created'].includes(m.state)),
      // Creating members never issues a token, launches, adds cost or grants a sensitive permission.
      impact: { members: create, tokens: 0, launches: 0, paidResources: 0, sensitivePermissions: 0 },
      requestDigest: await teamRequestDigest(members),
    };
  }

  /** Recheck a stored step with current rights before a decision or an execution. */
  async function check(identity, step, planId) {
    if (!step?.executable || !await authorized(identity)) return false;
    const owner = await ownerOf(identity);
    if (!owner || await ownerReadOnly(identity.ownerId, identity.project)) return false;
    const context = { project: identity.project, planId, ownerId: identity.ownerId, roles: await projectRoles(identity.project), seen: new Set() };
    for (const planned of step.members) {
      if (planned.state === 'created') {
        const row = await memberOf(planned.memberId);
        if (!row || row.owner_id !== identity.ownerId) return false;
        continue;
      }
      if (planned.state !== 'executable') continue;
      const now = await member({ ...planned, projects: [] }, context);
      if (!['executable', 'created'].includes(now.state)) return false;
    }
    return true;
  }

  /** Create the executable members once. A member created earlier by the same plan id is reused, never rebuilt. */
  async function apply(planId, identity, step) {
    const memberIds = [];
    let created = 0, existing = 0;
    for (const planned of step.members.filter(m => ['executable', 'created'].includes(m.state))) {
      const id = planned.memberId ?? await plannedMemberId(planId, planned.name);
      if (await memberOf(id)) {
        existing++;
        memberIds.push(id);
        continue;
      }
      // Rights can change between members; stop with what exists.
      const owner = await ownerOf(identity);
      if (!owner || !await authorized(identity)) throw new ApiError(403, 'SECRETARY_FORBIDDEN', '祕書沒有此操作權限');
      const body = { name: planned.name, roleKey: planned.roleKey, role: planned.role, projects: [identity.project] };
      for (const key of FIELDS) body[key] = planned[key];
      await createMember(owner, body, id);
      created++;
      memberIds.push(id);
    }
    return { memberIds, created, existing };
  }

  return { preview, check, apply };
}
