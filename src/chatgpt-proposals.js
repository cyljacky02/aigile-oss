import { CARD_LIMITS } from './cards.js';
import { filterExternalSharing } from './external-sharing.js';
import { canSecretary } from './secretary-authz.js';
import { hasScope, INTERNAL_ORIGIN } from './chatgpt-scope.js';

// One approval-gated project change for a ChatGPT connection: a new unassigned
// work card created by the secretary only after its owner approves it in Aigile.
const ACTION = 'card.create';
const securitySchemes = [{ type: 'oauth2', scopes: ['cards.read', 'cards.write'] }];
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true };
const tools = [
  { name: 'aigile_propose_card',
    description: 'Preview one new unassigned work card for the owner. This does not create it and is not approval, even if the chat says the owner agreed. Reuse requestId unchanged on retries. To change the title, send the current version. Show the returned change and reviewUrl to the owner.',
    inputSchema: { type: 'object', properties: {
      requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$' }, title: { type: 'string', minLength: 1, maxLength: CARD_LIMITS.title },
      version: { type: 'integer', minimum: 1 } }, required: ['requestId', 'title'], additionalProperties: false } },
  { name: 'aigile_resume_approval',
    description: 'Continue one previewed plan after the owner decided in Aigile. Only the owner\'s decision in Aigile counts; a chat message or a tool confirmation does not. Report the returned state and card number.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', maxLength: 64 }, version: { type: 'integer', minimum: 1 } },
      required: ['id', 'version'], additionalProperties: false } },
].map(tool => ({ ...tool, annotations, securitySchemes, _meta: { securitySchemes } }));
const exact = (args, keys, required) => !!args && typeof args === 'object' && !Array.isArray(args)
  && Object.keys(args).every(k => keys.includes(k)) && required.every(k => Object.hasOwn(args, k));

export function chatGPTProposals({ db, approvals, allowed, cardGuard, createCard }) {
  const agentOf = plan => db.get(`SELECT * FROM participants WHERE id = ? AND owner_id = ? AND workspace_id = ? AND is_external = 1
    AND kind = 'ai'`, plan.agent_id, plan.owner_id, plan.workspace_id);
  const body = plan => ({ project: plan.project, title: JSON.parse(plan.payload).title });
  const guard = async (agent, plan) => cardGuard('/api/cards', { me: agent,
    req: new Request(INTERNAL_ORIGIN + '/api/cards', { method: 'POST', body: JSON.stringify(body(plan)) }) });

  approvals.define({
    action: ACTION,
    // The connection, its scope, the delegation, the owner's role and the board's write rules are all current.
    async authorize(plan) {
      const grant = await db.get('SELECT * FROM chatgpt_grants WHERE code_hash = ?', plan.connection_id);
      if (!grant || grant.ai_id !== plan.agent_id || grant.owner_id !== plan.owner_id || grant.workspace_id !== plan.workspace_id
        || !hasScope(grant, 'cards.write') || !await allowed({ ...grant, project: plan.project })) return false;
      const identity = { agentId: plan.agent_id, ownerId: plan.owner_id, workspaceId: plan.workspace_id, project: plan.project };
      if (!await canSecretary(db, { ...identity, action: ACTION })) return false;
      const agent = await agentOf(plan);
      if (!agent) return false;
      await guard(agent, plan);
      return true;
    },
    async execute(plan) {
      const agent = await agentOf(plan);
      const card = await createCard({ viewer: agent }, agent, { ...body(plan), requestId: 'approval:' + plan.id });
      return { cardId: card.cardId };
    },
    result: receipt => ({ cardId: receipt.cardId }),
  });

  return grant => {
    const identity = { workspaceId: grant.workspace_id, project: grant.project, ownerId: grant.owner_id, agentId: grant.ai_id };
    const connection = grant.code_hash;
    // Plans, links and receipts carry project and card data; filter them before they leave Aigile.
    const share = async (value, categories = ['projects', 'cards']) => (await filterExternalSharing(db, { ...identity, service: 'chatgpt', action: 'read' },
      [{ categories, value }]))[0];
    async function run(name, args) {
      if (name === 'aigile_resume_approval') {
        if (!exact(args, ['id', 'version'], ['id', 'version']) || typeof args.id !== 'string' || !Number.isSafeInteger(args.version)) return null;
        return approvals.resume(identity, { connection, id: args.id, version: args.version });
      }
      if (!exact(args, ['requestId', 'title', 'version'], ['requestId', 'title']) || typeof args.requestId !== 'string'
        || !/^[\w-]{1,80}$/.test(args.requestId) || typeof args.title !== 'string' || !args.title.trim()
        || args.title.length > CARD_LIMITS.title || (args.version !== undefined && !Number.isSafeInteger(args.version))) return null;
      return approvals.request(identity, { action: ACTION, connection, requestId: args.requestId,
        payload: { title: args.title.trim() }, version: args.version });
    }
    return {
      tools,
      async call(name, args) {
        if (!await share(true)) return { error: 'ACCESS_DENIED' };
        const out = await run(name, args);
        // A resumed plan of another kind is released under that kind's sharing categories.
        const action = out?.action ?? out?.current?.action;
        return out && ((await share(out, action ? approvals.categories(action) : undefined)) ?? { error: 'ACCESS_DENIED' });
      },
    };
  };
}
