// Deterministic synthetic data for the differential tests and the measurements.
export function random(seed) { let a = seed; const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] }; }
const DAY = 86_400_000, T0 = Date.parse('2026-12-01T00:00:00.000Z');
export const iso = n => new Date(T0 - n).toISOString();
export const PROJECTS = Array.from({ length: 150 }, (_, i) => `proj-${i}`); // more than D1's 100 parameters
export const PEOPLE = ['h1', 'h2', 'ai-1', "o'brien", '小明'];
export const NAMES = ['alpha', 'Alpha', 'ALPHA', 'beta', 'Zeta', '_x', '專案', '客戶', 'éclair', 'a b', '10', '9', "q'uote", '"dq"', '100%'];

export function fixtureRows({ audit = 600, cards = 250 } = {}) {
  const r = random(7), out = { projects: [], audit_log: [], cards: [], card_flows: [], card_log: [], card_steps: [], project_templates: [] };
  PROJECTS.forEach((id, i) => out.projects.push({ id, name: id, created_at: iso(i), workspace_id: i % 5 === 4 ? 'other' : 'default' }));
  for (let i = 0; i < audit; i++) out.audit_log.push({ workspace_id: r.next() < 0.85 ? 'default' : 'other', project: r.next() < 0.2 ? null : r.pick(PROJECTS), actor_id: r.next() < 0.1 ? null : r.pick(PEOPLE),
    action: r.pick(['workspace.admin_role', 'project.create', "odd'action", '刪除']), target_id: r.next() < 0.3 ? null : 't' + r.int(50), detail: JSON.stringify({ n: i, text: r.pick(NAMES) }), at: iso(r.int(60) * DAY + r.int(DAY)) });
  for (let seq = 1; seq <= cards; seq++) {
    const project = PROJECTS[r.int(3)], updated = r.int(100) * DAY + r.int(5) * 1000;
    out.cards.push({ uid: 'u' + seq, type: r.pick(['工作', '阻塞', '決策', '人類紀錄']), title: r.pick(NAMES) + ' ' + seq, status: r.pick(['待處理', '進行中', '已完成']), project, proj_no: null, created_by: 'h1',
      created_at: iso(updated + DAY), updated_at: iso(updated), done_at: r.next() < 0.4 ? iso(updated) : null, verified_at: null });
    if (r.next() < 0.6) out.card_flows.push({ card_seq: seq, flow_id: r.pick(['flow-a', 'flow-b']), revision: 1, snapshot: '{"name":"F","steps":[{"id":"s1"}]}', state: r.next() < 0.5 ? null : '{"column":"進行中"}', set_by: 'h1', at: iso(updated) });
    for (let k = r.int(4); k > 0; k--) out.card_log.push({ card_seq: seq, at: iso(updated + k * 1000), by_id: r.pick(PEOPLE), via: r.pick(['認領', '交接', '系統']), text: r.pick(NAMES) });
    for (const step of ['s1', 's2']) if (r.next() < 0.5) out.card_steps.push({ card_seq: seq, flow_id: 'flow-a', step_id: step, status: 'done', revision: 1, by_id: 'h1', at: iso(updated + r.int(1000)) });
  }
  NAMES.forEach((name, i) => out.project_templates.push({ id: 'pt-' + i, workspace_id: i % 7 === 6 ? 'other' : 'default', name, visibility: 'open', statuses_json: '[]', retired_at: i % 5 === 4 ? iso(0) : null }));
  return out;
}
/** Through the production adapter, so every alternative starts from bytes the product itself wrote. */
export async function load(db, rows) {
  const statements = Object.entries(rows).flatMap(([table, list]) => list.map(row => [`INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, Object.values(row)]));
  for (let i = 0; i < statements.length; i += 200) await db.batch(statements.slice(i, i + 200));
}
