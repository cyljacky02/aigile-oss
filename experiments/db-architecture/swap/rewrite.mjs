// Puts one alternative into the real application without touching src/: the production modules are read,
// their SQL calls are replaced by calls to that alternative, and everything else (HTTP, permissions, validation) stays.
// Every replacement must match exactly once, so this fails loudly when production changes.
const cut = (s, from, to, text) => {
  const a = s.indexOf(from), b = s.indexOf(to, a);
  if (a < 0 || b < 0 || s.indexOf(from, a + 1) >= 0) throw new Error(`swap: expected exactly one match for: ${from.slice(0, 60)}`);
  return s.slice(0, a) + text + s.slice(b);
};
const rewrites = {
  'src/audit-log.ts': s => {
    s = cut(s, 'const projects = await db.all<{ id: string }>(', 'const allowed', 'const projects = await Q(db).projectIds(workspace);\n    ');
    return cut(s, 'const where = [', 'const items =', 'const rows = await Q(db).auditRows({ workspace, allowed, project, action, actorId, from, until, before, limit: limit + 1 });\n    ');
  },
  'src/card-timing.ts': s => {
    s = cut(s, 'const filters = [\n', '\n  }\n\n  async function evidence', 'return Q(db).timingCohort(project, iso(since), { actor, flow, type }) as Promise<CardRow[]>;');
    return cut(s, 'const ids = JSON.stringify(', 'const logsByCard', 'const ids = cards.map((card) => card.seq);\n    const [logs, steps] = await Promise.all([Q(db).timingLogs(ids), Q(db).timingSteps(ids)]);\n    ');
  },
  'src/project-templates.ts': s => {
    s = cut(s, 'const row = await db.get<TemplateRow>(', 'if (!row)', 'const row = await Q(db).templateFind(workspace, id) as TemplateRow | null;\n    ');
    s = cut(s, 'const { changes } = await db.run(', 'if (!changes)', 'const changes = await Q(db).templateUpdate(workspace, row, Object.fromEntries(set.split(", ").map((part, i) => [part.split(" ")[0], values[i]])));\n    ');
    s = cut(s, 'const rows = await db.all<TemplateRow>(', 'return c.json({ items', 'const rows = await Q(db).templateList(workspaceOf(me)) as TemplateRow[];\n      ');
    return cut(s, 'await db.run(\n        "INSERT INTO project_templates', 'return c.json({ id, ...spec }, 201)', 'await Q(db).templateInsert(workspaceOf(me), { id, name: spec.name, visibility: spec.visibility, statuses_json: JSON.stringify(spec.statuses) });\n      ');
  },
  'src/flow-deliveries.js': s => {
    const at = s.indexOf('export function deliveryStore(db) {');
    if (at < 0) throw new Error('swap: deliveryStore');
    return s.slice(0, at) + `export function deliveryStore(db) {
  const q = Q(db), changes = async n => ({ changes: await n });
  return { statement: q.deliveryStatement, queue: row => { const [sql, args] = q.deliveryStatement(row); return db.run(sql, ...args); }, record: (...a) => changes(q.deliveryRecord(...a)), claim: (...a) => changes(q.deliveryClaim(...a)),
    finish: (row, out, card, nextAt) => changes(q.deliveryFinish(row, out, card ?? null, nextAt ?? null)), get: q.deliveryGet, due: q.deliveryDue, expire: now => changes(q.deliveryExpire(now - RETENTION_MS)) };
}\n`;
  },
  // A reads through Drizzle's own drivers, so it needs the driver handle that the adapters keep private
  'src/db-node.js': s => cut(s, '    get exclusive()', '    get exclusive()', '    native: { sqlite: db },\n'),
  'src/db-pg-core.js': s => cut(s, "    kind: 'postgres',", "    kind: 'postgres',", '    native: { pool },\n'),
  'src/db-d1.js': s => cut(s, '    async get(', '    async get(', '    native: { d1 },\n'),
};
const usesQ = file => /audit-log|card-timing|project-templates|flow-deliveries/.test(file);
/** path relative to the repository → new source, or null when the file is not swapped */
export function rewrite(file, source, bridge) {
  const fn = rewrites[file];
  if (!fn) return null;
  return (usesQ(file) ? `import { queriesFor as Q } from ${JSON.stringify(bridge)};\n` : '') + fn(source.replaceAll('\r\n', '\n'));
}
