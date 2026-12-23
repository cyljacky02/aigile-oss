// queriesFor(db): the alternative chosen by EVAL_ALTERNATIVE, on top of the application's own db (with its restore lock).
import { create } from './chosen.mjs';
const known = new WeakMap();
export const used = globalThis[Symbol.for('aigile.evalUsed')] ??= { calls: 0 };
export function queriesFor(db) {
  used.calls++;
  let q = known.get(db);
  if (!q) known.set(db, q = create({
    dialect: db.kind === 'postgres' ? 'pg' : 'sqlite',
    all: ([sql, args]) => db.all(sql, ...args),
    values: async ([sql, args]) => (await db.all(sql, ...args)).map(row => Object.values(row)), // no two columns share a name in these queries
    write: async statements => (statements.length === 1 ? [await db.run(statements[0][0], ...statements[0][1])] : (await db.batch(statements)).map(changes => ({ changes }))).map(r => ({ ...r, rows: [] })),
  }, db));
  return q;
}
