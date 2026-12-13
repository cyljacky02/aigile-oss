import { canSecretary } from "./secretary-authz.js";
import { recordSecretaryActivity } from "./secretary-activity.js";

const grantEvent = (row, action, extra) => ({ workspaceId: row.workspace_id, ownerId: row.owner_id, agentId: row.agent_id,
  project: row.project, action, basisId: row.id, ...extra });

// Audit the standing grants a revocation batch ended at `at` because a right was lost.
export async function auditEndedStanding(db, at, executorId = null) {
  const rows = await db.all("SELECT * FROM standing_grants WHERE ended_at = ? AND reason = 'invalidated' ORDER BY id", at);
  for (const row of rows) {
    await recordSecretaryActivity(db, grantEvent(row, "standing.end", { executorId: executorId ?? row.agent_id, result: "refused",
      reason: "access_lost", basis: "owner", source: executorId ? "interactive" : "background", before: { enabled: true }, after: { enabled: false } }));
  }
}

// A standing grant narrows the saved secretary preset. It lets the secretary
// assign only new work of its project, work type and assignee without asking
// each time (see standing-dispatch.js); it never overrides another approval
// requirement, card rule or the owner's current rights.
export async function eligibleTarget(db, { workspaceId, project, targetId }) {
  const row = await db.get(`SELECT p.projects, p.owner_id, h.projects AS owner_projects,
      (SELECT value FROM app_settings WHERE key = 'read_only') AS viewers
    FROM participants p JOIN participants h ON h.id = COALESCE(p.owner_id, p.id)
    WHERE p.id = ? AND p.status = 'active' AND h.kind = 'human' AND h.status = 'active'
      AND (p.kind = 'human' OR (p.kind = 'ai' AND p.workspace_id = ? AND p.is_external = 0))
      AND ((? = 'default' AND h.workspace_id = 'default' AND h.workspace_removed_at IS NULL)
        OR EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = ? AND m.participant_id = h.id AND m.role IN ('member','admin')))`,
    targetId, workspaceId, workspaceId, workspaceId);
  if (!row || !row.projects.split(",").includes(project) || !row.owner_projects.split(",").includes(project)) return false;
  const viewers = JSON.parse(row.viewers ?? "{}")[project] ?? [];
  return Array.isArray(viewers) && !viewers.includes(row.owner_id || targetId);
}

// The original grant id is part of the job, never looked up by current scope.
export function standingGuard({ grantId, agentId, ownerId, workspaceId, project, workType, targetId }) {
  return [`EXISTS (SELECT 1 FROM standing_grants WHERE id = ? AND agent_id = ? AND owner_id = ? AND workspace_id = ?
    AND project = ? AND work_type = ? AND target_id = ? AND ended_at IS NULL AND (expires_at IS NULL OR expires_at > ?))`,
  [grantId, agentId, ownerId, workspaceId, project, workType, targetId, new Date().toISOString()]];
}

export async function canStandingGrant(db, job) {
  if (job.action !== "dispatch.plan" || ![job.grantId, job.workType, job.targetId].every(s => typeof s === "string" && s)) return false;
  if (!await canSecretary(db, job) || !await eligibleTarget(db, job)) return false;
  const [guard, params] = standingGuard(job);
  return !!await db.get(`SELECT 1 WHERE ${guard}`, ...params);
}

export async function canPropose(db, job) {
  return await canStandingGrant(db, job) && await canSecretary(db, { ...job, action: "suggest" })
    && await canSecretary(db, { ...job, action: "card.create" });
}

// Include the authorization code, access/refresh tokens and bound subscriptions
// in the same mutation on access loss. A write-only downgrade preserves reads.
export function endStanding({ project, participantId, grantId, agentId, ownerId, workspaceId, disconnect, ifDisabled }, at, reason = "invalidated") {
  const tests = ["ended_at IS NULL"], params = [at, reason];
  for (const [key, value] of Object.entries({ project, id: grantId, agent_id: agentId, owner_id: ownerId, workspace_id: workspaceId })) {
    if (value !== undefined) { tests.push(`${key} = ?`); params.push(value); }
  }
  if (participantId) {
    tests.push("(owner_id = ? OR agent_id = ? OR target_id = ? OR target_id IN (SELECT id FROM participants WHERE owner_id = ?))");
    params.push(participantId, participantId, participantId, participantId);
  }
  if (tests.length === 1) throw new Error("Missing revocation scope");
  const guard = ifDisabled ? " AND EXISTS (SELECT 1 FROM participants WHERE id = ? AND status = 'disabled' AND updated_at = ?)" : "";
  const args = ifDisabled ? [participantId, at] : [];
  const steps = [[`UPDATE standing_grants SET ended_at = ?, reason = ? WHERE ${tests.join(" AND ")}${guard}`, [...params, ...args]],
    [`UPDATE suggestions SET state = 'skipped', resolved_at = ? WHERE state = 'pending'
      AND json_extract(payload, '$.grantId') IN (SELECT id FROM standing_grants WHERE ended_at = ?)`, [at, at]]];
  // A ChatGPT connection serves several projects. Losing one project marks it lost
  // for the connections in scope, so it stays stopped there even if access comes
  // back, while the connection keeps serving its other projects. Only a scope
  // without a project ends the connection itself.
  if (disconnect && project !== undefined) {
    const filters = ["code_hash IS NOT NULL"], values = [];
    if (participantId) { filters.push("(owner_id = ? OR ai_id = ?)"); values.push(participantId, participantId); }
    if (workspaceId) { filters.push("workspace_id = ?"); values.push(workspaceId); }
    steps.push([`INSERT INTO app_settings (key, value) SELECT 'chatgpt-lost:' || code_hash || ':' || ?, '1' FROM chatgpt_grants
      WHERE ${filters.join(" AND ")}${guard} ON CONFLICT(key) DO NOTHING`, [project, ...values, ...args]]);
  } else if (disconnect) {
    const filters = [], values = [];
    if (participantId) { filters.push("(owner_id = ? OR ai_id = ?)"); values.push(participantId, participantId); }
    if (workspaceId) { filters.push("workspace_id = ?"); values.push(workspaceId); }
    if (!filters.length) throw new Error("Missing connection scope");
    steps.push([`DELETE FROM chatgpt_grants WHERE ${filters.join(" AND ")}${guard}`, [...values, ...args]]);
  }
  return steps;
}

export function registerStandingGrants({ db, route, url, owned, view, denied, invalid, readJson, nowIso, cardsApi, cardGuard, myAi }) {
  const path = url + "/standing-grants";
  const detail = row => ({ id: row.id, project: row.project, workType: row.work_type, targetId: row.target_id,
    createdAt: row.created_at, expiresAt: row.expires_at, endedAt: row.ended_at,
    status: row.reason ?? (row.expires_at && row.expires_at <= nowIso() ? "expired" : "active") });
  route("GET", path, async args => {
    const identity = await owned(args);
    const { agentId, ownerId, workspaceId } = identity;
    const { available } = await view(identity);
    const rows = await db.all(`SELECT * FROM standing_grants WHERE agent_id = ? AND owner_id = ? AND workspace_id = ?
      ORDER BY created_at DESC, id`, agentId, ownerId, workspaceId);
    return { items: rows.filter(g => available.some(p => p.id === g.project)).map(detail) };
  });
  route("POST", path, async args => {
    const identity = await owned(args);
    const { agentId, ownerId, workspaceId } = identity;
    const body = await readJson(args.req);
    const { project, workType, targetId, expiresAt } = body ?? {};
    if (![project, workType, targetId].every(v => typeof v === "string" && v) || !/^[\p{L}\p{N}._-]{1,48}$/u.test(workType)
      || Object.keys(body).some(k => !["project", "workType", "targetId", "expiresAt"].includes(k))
      || (expiresAt !== undefined && (typeof expiresAt !== "string" || !(Date.parse(expiresAt) > Date.now())))) {
      throw invalid("祕書委託設定錯誤");
    }
    if (!await canSecretary(db, { ...identity, project, action: "dispatch.plan" })
      || !await eligibleTarget(db, { workspaceId, project, targetId })) throw denied();
    const id = crypto.randomUUID();
    await recordSecretaryActivity(db, grantEvent({ id, workspace_id: workspaceId, owner_id: ownerId, agent_id: agentId, project }, "standing.create",
      { executorId: ownerId, result: "allowed", basis: "owner", source: "interactive", after: { enabled: true } }), [
      [`INSERT INTO standing_grants (id, workspace_id, agent_id, owner_id, project, work_type, target_id, created_at, expires_at)
        VALUES (?,?,?,?,?,?,?,?,?)`, [id, workspaceId, agentId, ownerId, project, workType, targetId, nowIso(), expiresAt ? new Date(expiresAt).toISOString() : null]],
    ]);
    return { __status: 201, ...detail(await db.get("SELECT * FROM standing_grants WHERE id = ?", id)) };
  });
  route("DELETE", path + "/:grantId", async args => {
    const { agentId, ownerId, workspaceId } = await owned(args);
    const row = await db.get(`SELECT * FROM standing_grants WHERE id = ? AND agent_id = ? AND owner_id = ? AND workspace_id = ? AND ended_at IS NULL`,
      args.params.grantId, agentId, ownerId, workspaceId);
    const steps = endStanding({ grantId: args.params.grantId, agentId, ownerId, workspaceId }, nowIso(), "revoked");
    if (row) await recordSecretaryActivity(db, grantEvent(row, "standing.revoke", { executorId: ownerId, result: "allowed", basis: "owner",
      source: "interactive", before: { enabled: true }, after: { enabled: false } }), steps);
    else await db.batch(steps);
    return { ok: true };
  });
  route("POST", path + "/:grantId/proposals", async args => {
    const identity = await owned(args);
    const body = await readJson(args.req.clone());
    if (!body || Object.keys(body).some(k => !["project", "workType", "targetId", "title", "requestId"].includes(k))) throw denied();
    const { project, workType, targetId, title, requestId } = body;
    const job = { ...identity, grantId: args.params.grantId, project, workType, targetId, action: "dispatch.plan" };
    if (!await canPropose(db, job)) throw denied();
    const ai = await myAi(args.me, identity.agentId, { allowExternal: true });
    await cardGuard("/api/suggestions", { me: ai, req: args.req });
    return cardsApi.createSuggestion({ ...args.ctx, viewer: ai }, ai,
      { project, kind: "create", title, requestId, why: workType, ownerId: targetId }, job);
  });
}
