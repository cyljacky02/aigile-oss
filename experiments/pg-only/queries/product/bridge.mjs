// The ported modules behind the signatures that src/core.js uses today (conditions as text with ?). Only needed while old and new code live together.
import { sql } from 'drizzle-orm'; import { ormOver, statement } from '../b/orm.ts'; import { params } from '../a/sql.ts';
const B = process.env.EVAL_OPTION === 'B', dir = B ? '../b/' : '../a/', CALLS = Symbol.for('evalpg.calls');
const modules = Object.fromEntries(await Promise.all(['audit-log', 'project-templates', 'recovery', 'login-attempts'].map(async n => [n, await import(`${dir}${n}.ts`)])));
export const { readVisibility } = modules['project-templates'];
const counted = db => new Proxy(db, { get(t, k) { const v = Reflect.get(t, k); return ['get', 'all', 'run', 'batch', 'arrays'].includes(k) ? (...a) => { globalThis[CALLS] = (globalThis[CALLS] ?? 0) + 1; return v.apply(t, a); } : v; } });
/** Writes go through db.batch, which the restore lock and the workspace fence already cover; reads go straight to the pool */
const ormFor = db => ormOver(async (text, values) => (/^\s*(\(\s*)*select\b/i.test(text) ? db.arrays(text, values) : (await db.batch([[text, values]], { rows: 'array' }))[0]));
const deps = d => { const db = counted(d.db); return { ...d, db, orm: ormFor(db) }; };
export const auditLog = d => modules['audit-log'].auditLog(deps(d));
export const projectTemplates = d => modules['project-templates'].projectTemplates(deps(d));
export const loginFor = (raw, lockMs, pairTtlMs) => { const db = counted(raw); return modules['login-attempts'].loginAttempts(B ? { db, orm: ormFor(db) } : db, { lockMs, pairTtlMs }); };
/** "id = ? AND x = ?" with its values, as option A or B writes a condition */
const condition = (text, args) => { const parts = text.split('?'); return B ? sql.join(parts.flatMap((p, i) => (i ? [sql`${sql.param(args[i - 1])}`, sql.raw(p)] : [sql.raw(p)]))) : $ => parts.reduce((all, p, i) => all + $(args[i - 1]) + p); };
export function recovery(d) {
  const m = modules.recovery.recovery(deps(d)), asEvent = new WeakMap();
  const event = (...a) => { const e = m.event(...a); if (!B) return e; const s = ['INSERT INTO audit_log (workspace_id, project, actor_id, action, target_id, detail, at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [e.workspace_id, e.project, e.actor_id, e.action, e.target_id, e.detail, e.at]]; asEvent.set(s, e); return s; };
  const back = e => (B ? asEvent.get(e) : e);
  return { ...m, event, assertEvent: (text, args, e) => m.assertEvent(condition(text, args), back(e)),
    adminWrite: (me, e, statements, { condition: text, args = [], ...rest } = {}) => m.adminWrite(me, back(e), statements, { ...rest, ...(text && { condition: condition(text, args) }) }),
    purgeMessages: (workspace, at, clause, [value], each) => m.purgeMessages(workspace, at, clause.split(' ')[0], value, each) };
}
