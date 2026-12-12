// A standing grant narrows the saved secretary preset. It never grants the
// ability to assign work directly or to override an approval requirement.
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

export function registerStandingGrants({ db, route, url, owned, view, denied, invalid, readJson, nowIso }) {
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
    const { effective } = await view(identity);
    if (!effective[project]?.includes("dispatch.plan") || !await eligibleTarget(db, { workspaceId, project, targetId })) throw denied();
    const id = crypto.randomUUID();
    await db.run(`INSERT INTO standing_grants (id, workspace_id, agent_id, owner_id, project, work_type, target_id, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, id, workspaceId, agentId, ownerId, project, workType, targetId, nowIso(), expiresAt ? new Date(expiresAt).toISOString() : null);
    return { __status: 201, ...detail(await db.get("SELECT * FROM standing_grants WHERE id = ?", id)) };
  });
  route("DELETE", path + "/:grantId", async args => {
    const { agentId, ownerId, workspaceId } = await owned(args);
    await db.run(`UPDATE standing_grants SET ended_at = ?, reason = 'revoked' WHERE id = ? AND agent_id = ?
      AND owner_id = ? AND workspace_id = ? AND ended_at IS NULL`, nowIso(), args.params.grantId, agentId, ownerId, workspaceId);
    return { ok: true };
  });
}
