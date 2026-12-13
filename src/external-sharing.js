import { canSecretary, secretaryHasRight } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';

const standard = ['projects', 'cards', 'workflows', 'messages', 'knowledge', 'documents'];
const categories = [...standard, 'attachments', 'dms', 'otherMemory'];
export const sharingCategories = categories;
const services = ['chatgpt'];
const defaults = { enabled: true, services, projects: 'all', categories: standard };
const validList = (list, allowed) => Array.isArray(list) && list.every(v => allowed.includes(v));
const validPolicy = value =>
  typeof value?.enabled === 'boolean' &&
  validList(value.services, services) &&
  (value.projects === 'all' || (Array.isArray(value.projects) && value.projects.every(p => typeof p === 'string' && p))) &&
  validList(value.categories, categories);
const key = ({ agentId, ownerId }) => `external-sharing:${agentId}:${ownerId}`;

async function settings(db, identity) {
  const row = await db.get(
    `SELECT external_sharing, (SELECT value FROM app_settings WHERE key = ?) AS personal
    FROM workspaces WHERE id = ?`,
    identity.agentId ? key(identity) : null,
    identity.workspaceId,
  );
  if (!row) return null;
  try {
    const policy = row.external_sharing === null ? defaults : JSON.parse(row.external_sharing);
    const personal = row.personal === null ? standard : JSON.parse(row.personal);
    return validPolicy(policy) && validList(personal, categories) ? { policy, personal } : null;
  } catch {
    return null;
  }
}

// Classify each independently releasable value at its source, before aggregation.
// Only projected values cross this boundary, never the input rows or rejection reasons.
// rightsOnly ignores the owner's pause switch: it answers whether the connection may
// stay, never whether data may be released now.
export async function filterExternalSharing(db, identity, fields, { rightsOnly = false } = {}) {
  const { service, project } = identity;
  const permitted = rightsOnly ? secretaryHasRight : canSecretary;
  if (!services.includes(service) || !(await permitted(db, identity))) return [];
  const state = await settings(db, identity);
  if (!state) return [];
  const { policy, personal } = state;
  if (
    !policy.enabled ||
    !policy.services.includes(service) ||
    (policy.projects !== 'all' && !policy.projects.includes(project))
  )
    return [];
  return fields
    .filter(
      field =>
        Array.isArray(field?.categories) &&
        field.categories.length > 0 &&
        field.categories.every(c => policy.categories.includes(c) && personal.includes(c)),
    )
    .map(field => field.value);
}

export function registerExternalSharing({
  db,
  route,
  requireHuman,
  requireAdmin,
  myAi,
  workspaceOf,
  readJson,
  invalid,
  ApiError,
  auditEvent,
  accessChanged,
}) {
  const workspace = '/api/workspace/external-sharing';
  const personal = '/api/my-ais/:id/external-sharing';
  const denied = () => new ApiError(403, 'SHARING_FORBIDDEN', '無法使用外部分享');
  const malformed = () => invalid('外部分享設定錯誤');
  for (const method of ['GET', 'PUT']) {
    route(method, workspace, async ({ ctx, me, req }) => {
      requireHuman(me);
      await requireAdmin(ctx, me);
      const workspaceId = workspaceOf(me);
      if (method === 'PUT') {
        const policy = await readJson(req);
        if (!validPolicy(policy) || Object.keys(policy).some(k => !Object.hasOwn(defaults, k))) throw malformed();
        if (policy.projects !== 'all') {
          const rows = await db.all('SELECT id FROM projects WHERE workspace_id = ? AND deleted_at IS NULL', workspaceId);
          const ids = rows.map(p => p.id);
          if (!validList(policy.projects, ids)) throw malformed();
        }
        await db.batch([
          ['UPDATE workspaces SET external_sharing = ?, revision = revision + 1 WHERE id = ?', [JSON.stringify(policy), workspaceId]],
          auditEvent(me, 'secretary.sharing.workspace', workspaceId, null, { enabled: policy.enabled }),
        ]);
        await accessChanged(workspaceId);
        return policy;
      }
      const state = await settings(db, { workspaceId });
      if (!state) throw denied();
      return state.policy;
    });
    route(method, personal, async ({ me, params, req }) => {
      requireHuman(me);
      const agent = await myAi(me, params.id, { allowExternal: true });
      if (!agent.is_external) throw denied();
      const identity = {
        agentId: agent.id,
        ownerId: me.id,
        workspaceId: workspaceOf(me),
        service: 'chatgpt',
        action: 'read',
      };
      if (method === 'PUT') {
        const body = await readJson(req);
        if (!validList(body?.categories, categories) || Object.keys(body).length !== 1) throw malformed();
        await recordSecretaryActivity(
          db,
          { ...identity, action: 'sharing', executorId: me.id, result: 'allowed', basis: 'owner', source: 'interactive' },
          [
            [
              'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
              [key(identity), JSON.stringify(body.categories)],
            ],
          ],
        );
        await accessChanged(identity.workspaceId);
      }
      const state = await settings(db, identity);
      if (!state) throw denied();
      const effective = {};
      for (const project of agent.projects.split(',').filter(Boolean)) {
        const values = await filterExternalSharing(
          db,
          { ...identity, project },
          categories.map(value => ({ categories: [value], value })),
        );
        if (values.length) effective[project] = values;
      }
      return { categories: state.personal, effective };
    });
  }
}
