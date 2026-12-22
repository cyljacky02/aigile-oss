// PROTOTYPE: desired-state skill delivery.
// skill_approvals is an append-only log: (ai_id, generation) -> the exact skill versions the owner approved.
// Appending is one INSERT guarded by the primary key, so concurrent approvals merge by retrying. No locks, no scope conflicts, no clocks.
// What the AI should have = head approval ∩ what it may still have. The etag names that set; "synced" means the client reported that etag.
export function registerSkillDesired({ route, db, ApiError, invalid, readJson, nowIso, sha256, requireHuman, myAi, skillsFor, projectsOf, filesOf, ring = () => {} }) {
  const ready = (async () => {
    await db.run('CREATE TABLE IF NOT EXISTS skill_approvals (ai_id TEXT NOT NULL, generation INTEGER NOT NULL, items TEXT NOT NULL, by_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (ai_id, generation))');
    await db.run('CREATE TABLE IF NOT EXISTS skill_observed (ai_id TEXT PRIMARY KEY, etag TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT NOT NULL, at TEXT NOT NULL)');
  })();
  const headOf = id => db.get('SELECT generation, items FROM skill_approvals WHERE ai_id = ? ORDER BY generation DESC LIMIT 1', id);
  async function desired(ai) {
    await ready;
    const head = await headOf(ai.id), pinned = head ? JSON.parse(head.items) : [];
    const rows = pinned.length ? await db.all("SELECT id, sha256 FROM skills WHERE status IN ('published', 'superseded') AND id IN (SELECT value FROM json_each(?))", JSON.stringify(pinned.map(x => x.skillId))) : [];
    const live = new Map(rows.map(r => [r.id, r.sha256])), mine = new Set(projectsOf(ai));
    const items = pinned.filter(x => mine.has(x.project) && live.get(x.skillId) === x.sha256); // revocation only ever subtracts
    return { generation: head?.generation || 0, items, etag: `${head?.generation || 0}.${(await sha256(JSON.stringify(items))).slice(0, 16)}` };
  }
  route('POST', '/api/my-ais/:id/skills/approve', async ({ me, params, req }) => {
    requireHuman(me); await ready;
    const ai = await myAi(me, params.id), b = await readJson(req), scope = b.project ?? null;
    if (scope !== null && !projectsOf(ai).includes(scope)) throw invalid('project');
    const now = await skillsFor(ai), pick = now.filter(x => x.install && (!scope || x.project === scope)).map(({ skillId, project, name, version, sha256: s, own, kind }) => ({ skillId, project, name, version, sha256: s, own, kind }));
    // the page sends the digests it displayed; anything that changed since then is refused, not silently substituted
    if (b.seen !== undefined && (!Array.isArray(b.seen) || pick.some(x => !b.seen.includes(x.sha256)))) throw new ApiError(409, 'SKILLS_CHANGED', '技能在你確認之後有新版，請重新確認');
    // First approval on an existing site: what is installed today is the starting point, so approving one project does not remove the others.
    const installed = async () => { const own = new Map(now.map(x => [x.skillId, x])); return (await db.all('SELECT s.id, s.project, s.name, s.version, s.sha256, i.place FROM skill_installs i JOIN skills s ON s.id = i.skill_id WHERE i.ai_id = ?', ai.id)).map(r => ({ skillId: r.id, project: own.get(r.id)?.project || r.project, name: r.name, version: r.version, sha256: r.sha256, own: own.get(r.id)?.own ?? r.place === 'own', kind: own.get(r.id)?.kind || 'skill' })); };
    for (let i = 0; i < 20; i++) {
      const head = await headOf(ai.id), old = head ? JSON.parse(head.items) : await installed();
      const items = JSON.stringify([...(scope ? old.filter(x => x.project !== scope) : []), ...pick].sort((x, y) => (x.skillId < y.skillId ? -1 : 1)));
      if (head?.items === items) return { generation: head.generation, joined: true };
      const r = await db.run('INSERT INTO skill_approvals (ai_id, generation, items, by_id, at) VALUES (?,?,?,?,?) ON CONFLICT(ai_id, generation) DO NOTHING', ai.id, (head?.generation || 0) + 1, items, me.id, nowIso());
      if (r.changes) ring(ai);
      if (r.changes) return { generation: (head?.generation || 0) + 1, joined: false };
    }
    throw new ApiError(503, 'BUSY', 'retry');
  });
  const aiOnly = me => { if (me.kind !== 'ai') throw new ApiError(403, 'FORBIDDEN', 'AI only'); };
  route('GET', '/api/me/skills/desired', async ({ me }) => { aiOnly(me); return desired(me); });
  route('GET', '/api/me/skills/desired/:id', async ({ me, params }) => {
    aiOnly(me);
    if (!(await desired(me)).items.some(x => x.skillId === params.id)) throw new ApiError(404, 'NOT_FOUND', 'not approved');
    return { files: await filesOf(await db.get('SELECT * FROM skills WHERE id = ?', params.id)) };
  });
  route('POST', '/api/me/skills/observed', async ({ me, req }) => {
    aiOnly(me); await ready; const b = await readJson(req);
    if (!/^\d+\.[0-9a-f]{16}$/.test(b.etag || '')) throw invalid('etag');
    await db.run('INSERT INTO skill_observed (ai_id, etag, ok, detail, at) VALUES (?,?,?,?,?) ON CONFLICT(ai_id) DO UPDATE SET etag = excluded.etag, ok = excluded.ok, detail = excluded.detail, at = excluded.at', me.id, b.etag, b.ok ? 1 : 0, String(b.detail || '').slice(0, 300), nowIso());
    return { ok: true, etag: (await desired(me)).etag }; // a stale reporter learns it immediately
  });
  route('GET', '/api/my-ais/:id/skills/delivery', async ({ me, params }) => {
    requireHuman(me); const ai = await myAi(me, params.id), d = await desired(ai), o = await db.get('SELECT * FROM skill_observed WHERE ai_id = ?', ai.id);
    return { ...d, observed: o?.etag || null, state: o?.etag !== d.etag ? 'pending' : o.ok ? 'synced' : 'blocked', detail: o?.detail || '' };
  });
  return { etag: async ai => (await desired(ai)).etag };
}
