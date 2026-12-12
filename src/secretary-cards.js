import { canSecretary } from "./secretary-authz.js";
import { filterExternalSharing } from "./external-sharing.js";
import { CARD_LIMITS } from "./cards.js";

const string = { type: "string", minLength: 1 };
const common = {
  project: string,
  version: { type: "integer", minimum: 0, description: "Use the current version from aigile_card_context." },
  requestId: { ...string, maxLength: 96, description: "Unique per operation. Reuse unchanged on every retry, even after a timeout." },
  publish: { type: "boolean", enum: [true], description: "Only for an explicit request to publish this exact item. Never send private discussion or drafts." },
};
const fields = Object.fromEntries(["title", "reason", "next", "blocker", "criteria"].map(k => [k, { ...string, maxLength: CARD_LIMITS[k] }]));
const securitySchemes = [{ type: "oauth2", scopes: ["cards.read", "cards.write"] }];
function tool(action, name, description, properties, required, destructiveHint = false) {
  const readOnlyHint = action === "read";
  return { action, categories: ["projects", "cards"], value: {
    name, description: description + (readOnlyHint ? "" : " Ask the owner when the target or public wording is unclear. Never auto-retry a conflict; ask for reconfirmation."),
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint, destructiveHint, openWorldHint: false, idempotentHint: true },
    securitySchemes, _meta: { securitySchemes },
  } };
}
const tools = [
  tool("read", "aigile_card_context", "Get the connected project and board version for creation. Provide an exact cardId for current card status and version instead. Never guess a card number.", { cardId: string }, []),
  tool("card.create", "aigile_card_create", "Create a work card in the confirmed project. Use the board version.", { ...common, ...fields }, [...Object.keys(common), "title"]),
];
const denied = { error: "ACCESS_DENIED" };
const clarify = { error: "CLARIFY", next: "Ask the owner to confirm the project, exact target and public content before writing." };
const conflict = { error: "VERSION_CONFLICT", next: "Show the latest state and ask the owner to reconfirm before a new request." };
function valid({ properties, required }, args) {
  return args && typeof args === "object" && !Array.isArray(args) && required.every(k => Object.hasOwn(args, k)) &&
    Object.entries(args).every(([k, v]) => {
      if (!Object.hasOwn(properties, k)) return false;
      const p = properties[k];
      if (p.enum) return p.enum.includes(v);
      if (p.type === "integer") return Number.isSafeInteger(v) && v >= p.minimum;
      return typeof v === "string" && v.trim() && v.length <= (p.maxLength ?? 256);
    });
}

export function secretaryCards(grant, { db, cardsApi, withWorkspaceWrite, assertWritable, assertNoSecret,
  seqOfCardId, pubNo, sha256, createMessage, loadPeople, loadReadOnly, audit, ApiError }) {
  const { project, ai_id: agentId, owner_id: ownerId, workspace_id: workspaceId } = grant;
  const identity = { agentId, ownerId, workspaceId, project, service: "chatgpt" };
  async function share({ action, categories }, value) {
    const [out] = await filterExternalSharing(db, { ...identity, action }, [{ categories, value }]);
    return out;
  }
  async function execute(spec, args) {
    const board = await db.get("SELECT name, board_revision FROM projects WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL AND archived = 0", project, workspaceId);
    if (!board) return denied;
    const state = { project, name: board.name, version: board.board_revision };
    if (spec.action === "read") return state;
    if (args.project !== project) return clarify;
    if (!await canSecretary(db, { ...identity, action: spec.action })) return denied;
    const me = await db.get("SELECT * FROM participants WHERE id = ? AND owner_id = ? AND is_external = 1", agentId, ownerId);
    if (!me) return denied;
    await assertWritable(me, project);
    await assertNoSecret(JSON.stringify(args));
    const ctx = { viewer: me };
    if (args.version !== board.board_revision) return { ...conflict, ...state };
    const { requestId, publish, version, ...body } = args;
    const card = await cardsApi.createCard(ctx, me, { ...body, requestId: "chatgpt:" + requestId });
    return { project, cardId: card.cardId, version: card.version, status: card.status, agentId, duplicate: !!card.duplicate };
  }
  return {
    names: tools.map(t => t.value.name),
    tools: async () => (await Promise.all(tools.map(t => share(t, t.value)))).filter(Boolean),
    async call(name, args) {
      const spec = tools.find(t => t.value.name === name);
      if (!await share(spec, true)) return denied;
      if (!valid(spec.value.inputSchema, args)) return clarify;
      try {
        const result = spec.action === "read" ? await execute(spec, args) : await withWorkspaceWrite(workspaceId, () => execute(spec, args));
        return await share(spec, result) ?? denied;
      } catch (error) {
        return error instanceof ApiError ? denied : { error: "WRITE_UNCONFIRMED", next: "Retry only with identical arguments." };
      }
    },
  };
}
