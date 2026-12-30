// 授權列的投影與新舊比對。投影來源是現行欄位；比對結果只記錄，不影響權限。
import { projectAccess } from './access-policy.js';
import { returnsRows } from './guarded-writes.js';

export const LEGACY = 'legacy';
const KEYS = ['project_leaders', 'read_only'];
const ACTIONS = ['discover', 'read', 'write', 'manage'];
const INSERT_ROWS = 500; // 每列 6 個參數；一句的參數有上限（65,535）
const list = value => String(value ?? '').split(',').map(id => id.trim()).filter(Boolean);

// 純函式：現行資料 → 應有的授權列
export function projectGrants({ participants, memberships, projects, leaders = {}, readOnly = {} }) {
  const rows = new Map(), known = new Set(projects.map(p => p.id));
  const add = (subject, type, id, role) => rows.set(JSON.stringify([subject, type, id]), { subject_id: subject, resource_type: type, resource_id: id, role });
  for (const p of participants) {
    if (p.kind === 'system' || p.status === 'deleted') continue;
    const human = p.kind === 'human', home = p.workspace_id || 'default';
    if (human && p.platform_role === 'admin') add(p.id, 'platform', '*', 'admin');
    if (home === 'default' ? !p.workspace_removed_at : !human) add(p.id, 'workspace', home, human && Number(p.is_admin) === 1 ? 'admin' : 'member');
    for (const id of list(p.projects)) {
      if (!known.has(id)) continue;
      add(p.id, 'project', id, !human ? 'member' : (readOnly[id] || []).includes(p.id) ? 'viewer' : (leaders[id] || []).includes(p.id) ? 'admin' : 'member');
    }
  }
  for (const m of memberships) if (m.role !== 'removed') add(m.participant_id, 'workspace', m.workspace_id, m.role === 'admin' ? 'admin' : 'member');
  return rows;
}

// 這句寫入會不會改到授權的來源資料（心跳、改名這類不算）
export function touchesAccess(statement, args = []) {
  const sql = (statement.text ?? statement).replaceAll('"', ''); // Drizzle 的名稱有引號
  if (/^\s*(INSERT|DELETE)\b[\s\S]*?\b(INTO|FROM)\s+(participants|workspace_members|projects)\b/i.test(sql)) return true;
  if (/^\s*UPDATE\s+(workspace_members|projects)\s+SET\b[\s\S]*\b(role|deleted_at|purged_at|workspace_id)\s*=/i.test(sql)) return true;
  if (/^\s*UPDATE\s+participants\s+SET\b[\s\S]*?\b(projects|is_admin|platform_role|status|workspace_id|workspace_removed_at)\s*=/i.test(sql.split(/\bWHERE\b/i)[0])) return true;
  return /^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\bapp_settings\b/i.test(sql)
    && (/^\s*DELETE FROM app_settings\s*$/i.test(sql) || KEYS.some(key => sql.includes(`'${key}'`) || args.includes(key)));
}

export function createAccessShadow({ db, onDifference = () => {} }) {
  let dirty = true, running = Promise.resolve();
  const stats = { since: new Date().toISOString(), checks: 0, decisions: 0, reconciled: 0, differences: { policy: 0, projection: 0, staleLegacy: 0 }, samples: [] };
  const observed = Object.create(db);
  const watch = statements => { if (statements.some(([sql, args]) => touchesAccess(sql, args))) dirty = true; };
  // 寫入完成後才標記：先標記的話，別的請求可能拿寫入前的資料投影完又清掉標記
  observed.run = async (sql, ...args) => { try { return await db.run(sql, ...args); } finally { watch([[sql, args]]); } };
  observed.query = async (config, values) => { try { return await db.query(config, values); } finally { watch([[config, values]]); } };
  observed.batch = async (statements, ...rest) => { try { return await db.batch(statements, ...rest); } finally { watch(statements); } };
  for (const method of ['get', 'all']) { // 用 RETURNING 的寫入
    observed[method] = async (sql, ...args) => { try { return await db[method](sql, ...args); } finally { if (returnsRows(sql)) watch([[sql, args]]); } };
  }

  async function expected() {
    const [participants, memberships, projects, settings] = await Promise.all([
      db.all('SELECT id, kind, status, workspace_id, workspace_removed_at, is_admin, platform_role, projects FROM participants'),
      db.all('SELECT workspace_id, participant_id, role FROM workspace_members'),
      db.all('SELECT id FROM projects WHERE deleted_at IS NULL'),
      db.all("SELECT key, value FROM app_settings WHERE key IN ('project_leaders', 'read_only')"),
    ]);
    const json = key => { try { return JSON.parse(settings.find(row => row.key === key)?.value || '{}') || {}; } catch { return {}; } };
    return projectGrants({ participants, memberships, projects, leaders: json(KEYS[0]), readOnly: json(KEYS[1]) });
  }
  async function reconcileNow() {
    dirty = false;
    try {
      const want = await expected(), at = new Date().toISOString(), statements = [];
      for (const row of await db.all('SELECT subject_id, resource_type, resource_id, role FROM access_grants WHERE source = ?', LEGACY)) {
        const key = JSON.stringify([row.subject_id, row.resource_type, row.resource_id]), next = want.get(key);
        want.delete(key);
        const where = 'WHERE subject_id = ? AND resource_type = ? AND resource_id = ? AND source = ?', args = [row.subject_id, row.resource_type, row.resource_id, LEGACY];
        if (!next) statements.push([`DELETE FROM access_grants ${where}`, args]);
        else if (next.role !== row.role) statements.push([`UPDATE access_grants SET role = ?, granted_at = ? ${where}`, [next.role, at, ...args]]);
      }
      const missing = [...want.values()];
      for (let i = 0; i < missing.length; i += INSERT_ROWS) {
        const rows = missing.slice(i, i + INSERT_ROWS);
        statements.push([`INSERT INTO access_grants (subject_id, resource_type, resource_id, source, role, granted_at) VALUES ${rows.map(() => '(?,?,?,?,?,?)').join(',')}
          ON CONFLICT (subject_id, resource_type, resource_id, source) DO UPDATE SET role = excluded.role, granted_at = excluded.granted_at`,
        rows.flatMap(row => [row.subject_id, row.resource_type, row.resource_id, LEGACY, row.role, at])]);
      }
      for (let i = 0; i < statements.length; i += 500) await db.batch(statements.slice(i, i + 500));
      stats.reconciled += statements.length;
      return statements.length;
    } catch (error) { dirty = true; throw error; }
  }
  // 同一份程式一次只跑一個，避免較舊的投影蓋掉較新的
  const reconcile = (force = false) => (running = running.catch(() => {}).then(() => (force || dirty ? reconcileNow() : 0)));

  async function actorOf(me) {
    const ids = [me.id, ...(me.kind === 'ai' && me.owner_id ? [me.owner_id] : [])];
    const rows = await db.all(`SELECT subject_id, resource_type, resource_id, role, expires_at FROM access_grants WHERE subject_id IN (${ids.map(() => '?').join(',')})`, ...ids);
    return { kind: me.kind, grants: rows.filter(r => r.subject_id === me.id), ownerGrants: rows.filter(r => r.subject_id !== me.id) };
  }
  // legacy(fresh)：回傳 { me, projects, decide(project) }；fresh 時跳過快取重讀
  async function compare(legacy) {
    const diff = (view, actor) => view.projects.flatMap(project => {
      const before = view.decide(project), after = projectAccess(actor, project);
      stats.decisions += ACTIONS.length;
      return ACTIONS.filter(action => !!before[action] !== after[action])
        .map(action => ({ actorId: view.me.id, kind: view.me.kind, project: project.id, action, legacy: !!before[action], grants: after[action] }));
    });
    await reconcile();
    const view = await legacy(false);
    stats.checks++;
    let actor = await actorOf(view.me);
    const first = diff(view, actor);
    if (!first.length) return;
    // 有差異才重讀，分辨是舊快取過期、投影漏跟，還是規則真的不同
    const fresh = await legacy(true);
    actor = await actorOf(fresh.me);
    let left = diff(fresh, actor), type = 'staleLegacy', found = first;
    if (left.length) {
      found = left; type = 'projection';
      await reconcile(true);
      const settled = await legacy(true);
      left = diff(settled, await actorOf(settled.me));
      if (left.length) { found = left; type = 'policy'; }
    }
    stats.differences[type] += found.length;
    for (const item of found) {
      const sample = { type, at: new Date().toISOString(), ...item };
      stats.samples = [...stats.samples, sample].slice(-20);
      onDifference(sample);
    }
  }
  return { db: observed, compare, reconcile, stats };
}
