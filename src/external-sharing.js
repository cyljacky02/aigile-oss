import { canSecretary, secretaryHasRight } from './secretary-authz.js';
import { recordSecretaryActivity } from './secretary-activity.js';
import { recordSource, untraced } from './release-provenance.js';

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

// Attachments are posted as platform-written text after the member's note:
// "[文件] name（size，SHA-256 prefix…）… 下載：GET /api/files/id", or a numbered
// list of such lines. Without the attachments category, everything from that
// marker on is replaced by one generic marker, so no name, size, hash, path or
// file count leaves; stray download paths and hashes elsewhere are removed too.
export const ATTACHMENT_WITHHELD = '[attachment withheld]';
const attachmentBlock = /\[文件\][\s\S]*$/;
const attachmentTraces = /\/api\/files\/[A-Za-z0-9_-]+|SHA-256 [0-9a-f]+…?/g;
const withholdAttachments = text => text.replace(attachmentBlock, ATTACHMENT_WITHHELD).replace(attachmentTraces, ATTACHMENT_WITHHELD);

// Card titles and card text also reach messages: the platform posts card notices
// "[通知] 【project】MAIN-12 title：blocker, decision note…" (likewise [退回] and
// [交接]), and notices and members quote a card as MAIN-12「title」. Without the
// cards category, everything after the card number of such a notice, and the
// quoted text, becomes one marker. Card numbers stay: they identify, they do not
// describe. A member's own words stay as written; a title typed freely in them is
// an accepted residual. A message in the shape of a card notice is treated as
// one whoever wrote it.
export const CARD_WITHHELD = '[card withheld]';
const cardKey = '[A-Z]{1,5}-\\d+';
const cardNotice = new RegExp(`^(\\[(?:通知|退回|交接)\\] (?:【[^】\\n]*】)?${cardKey})(?![\\d-])[\\s\\S]*$`);
const cardQuote = new RegExp(`(${cardKey}\\s*「)[^」]*(」)`, 'g');
const withholdCards = text => {
  const notice = cardNotice.exec(text);
  return notice ? `${notice[1]} ${CARD_WITHHELD}` : text.replace(cardQuote, `$1${CARD_WITHHELD}$2`);
};

// Apply a text redaction to every string of a plain value; unchanged values keep their identity.
function redact(value, edit) {
  if (typeof value === 'string') {
    const out = edit(value);
    return out === value ? value : out;
  }
  if (Array.isArray(value)) {
    const out = value.map(v => redact(v, edit));
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => {
    const next = redact(v, edit);
    changed ||= next !== v;
    return [k, next];
  }));
  return changed ? out : value;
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
  const shared = c => policy.categories.includes(c) && personal.includes(c);
  const kept = fields.filter(
    field => Array.isArray(field?.categories) && field.categories.length > 0 && field.categories.every(shared),
  );
  // Text that needs a category not shared now is redacted; text that would have been needs it.
  const embedded = [
    ['attachments', withholdAttachments],
    ['cards', withholdCards],
  ];
  const released = kept.map(field =>
    embedded.reduce((value, [category, edit]) => (shared(category) ? value : redact(value, edit)), field.value),
  );
  // A reply that carries this data must still be allowed to when it leaves: record the
  // project, the action and every category the released values needed, embedded ones included.
  if (released.length && !rightsOnly) {
    const needed = new Set(kept.flatMap(field => field.categories));
    for (const [category, edit] of embedded) {
      if (shared(category) && kept.some(field => redact(field.value, edit) !== field.value)) needed.add(category);
    }
    recordSource(identity, project, [...needed], identity.action, identity.workId);
  }
  return released;
}

// Make every recorded release decision again, now. entries: [{ identity, categories }].
export async function stillReleasable(db, entries) {
  for (const { identity, categories } of entries) {
    const out = await untraced(() => filterExternalSharing(db, identity, [{ categories, value: true }]));
    if (out.length !== 1) return false;
  }
  return true;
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
