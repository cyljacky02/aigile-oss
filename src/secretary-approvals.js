import { canSecretary } from "./secretary-authz.js";
import { CARD_LIMITS } from "./cards.js";

const ttl = 5 * 60_000;
const valid = (args, keys) => args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).every(k => keys.includes(k));
const identity = g => ({ agentId: g.ai_id, ownerId: g.owner_id, workspaceId: g.workspace_id, project: g.project });

export function secretaryApprovals(db, { requireHuman, workspaceOf }) {
  async function request({ workspaceId, project, ownerId, agentId, grantId, action, requestId, payload }) {
    const content = JSON.stringify(payload);
    const expires = new Date(Date.now() + ttl).toISOString();
    await db.run(`INSERT INTO secretary_approvals (id, workspace_id, project, owner_id, agent_id, grant_id,
      action, request_id, payload, version, state, expires_at) VALUES (?,?,?,?,?,?,?,?,?,1,?,?)
      ON CONFLICT(grant_id, action, request_id) DO NOTHING`, crypto.randomUUID(), workspaceId, project, ownerId,
    agentId, grantId, action, requestId, content, "pending", expires);
    const row = await db.get(`SELECT * FROM secretary_approvals WHERE grant_id = ? AND action = ? AND request_id = ?`, grantId, action, requestId);
    return row?.payload === content ? row : null;
  }
  async function verify(me, plan, version, decision) {
    requireHuman(me);
    if (me.id !== plan.owner_id || workspaceOf(me) !== plan.workspace_id || !["approve", "reject"].includes(decision)) return false;
    const now = new Date(Date.now()).toISOString();
    return !!await db.run(`UPDATE secretary_approvals SET state = ?, decided_by = ?, decided_at = ?
      WHERE id = ? AND action = ? AND version = ? AND state = ? AND expires_at > ?`,
    decision === "approve" ? "approved" : "rejected", me.id, now, plan.id, plan.action, version, "pending", now);
  }
  return { request, verify };
}

export function registerCardApprovals({ db, issuer, cardGuard, myAi, route, requireHuman, workspaceOf, allowed, ApiError, readJson }) {
  const plans = secretaryApprovals(db, { requireHuman, workspaceOf });
  const action = "card.create";
  const denied = () => new ApiError(403, "SECRETARY_FORBIDDEN", "祕書沒有此操作權限");
  const conflict = () => new ApiError(409, "APPROVAL_CHANGED", "核准已失效，請重新預覽。");
  function view(plan) {
    const { id, version, state, project } = plan;
    const query = new URLSearchParams({ id, version, workspace: plan.workspace_id });
    return { id, version, state, action, project, ...JSON.parse(plan.payload), expiresAt: plan.expires_at, reviewUrl: `${issuer}/chatgpt/approval?${query}` };
  }
  async function review({ me, params, url }) {
    requireHuman(me);
    const plan = await db.get(`SELECT * FROM secretary_approvals WHERE id = ? AND action = ? AND owner_id = ? AND workspace_id = ?`,
      params.id, action, me.id, workspaceOf(me));
    if (!plan) throw denied();
    const grant = await db.get("SELECT * FROM chatgpt_grants WHERE code_hash = ?", plan.grant_id);
    if (!await allowed(grant) || !await canSecretary(db, { ...identity(grant), action })) throw denied();
    if (String(plan.version) !== url.searchParams.get("version")) throw conflict();
    return plan;
  }
  const path = "/api/chatgpt/approvals/:id";
  route("GET", path, async args => view(await review(args)));
  route("POST", path, async args => {
    const plan = await review(args);
    const body = await readJson(args.req);
    if (!valid(body, ["version", "decision"]) || !["approve", "reject"].includes(body.decision)) {
      throw new ApiError(400, "INVALID_REQUEST", "核准已失效，請重新預覽。");
    }
    if (plan.version !== body.version || !await plans.verify(args.me, plan, body.version, body.decision)) throw conflict();
    return view(await review(args));
  });
  return async (grant, tool, args) => {
    const actor = identity(grant);
    if (!await canSecretary(db, { ...actor, action })) return null;
    if (tool === "aigile_resume_approval") {
      if (!valid(args, ["id", "version"]) || typeof args.id !== "string" || !Number.isSafeInteger(args.version)) return null;
      const plan = await db.get("SELECT * FROM secretary_approvals WHERE id = ? AND version = ? AND grant_id = ? AND action = ?",
        args.id, args.version, grant.code_hash, action);
      return plan ? view(plan) : null;
    }
    if (tool !== "aigile_propose_card" || !valid(args, ["requestId", "title"]) || typeof args.title !== "string" ||
      !args.title.trim() || args.title.length > CARD_LIMITS.title || typeof args.requestId !== "string" || !/^[\w-]{1,80}$/.test(args.requestId)) return null;
    const me = await myAi({ id: actor.ownerId, workspace_id: actor.workspaceId }, actor.agentId, { allowExternal: true });
    const payload = { title: args.title.trim() };
    const req = new Request(issuer, { method: "POST", body: JSON.stringify({ project: actor.project, ...payload }) });
    await cardGuard("/api/cards", { me, req });
    const plan = await plans.request({ ...actor, action, grantId: grant.code_hash, requestId: args.requestId, payload });
    return plan ? view(plan) : null;
  };
}
