// The PostgreSQL-only adapter: db-pg-core.js without the translator, plus array rows for Drizzle. Used by options A and B.
const RETURNING = /\bRETURNING\b/i;
export function pgDb(pool) {
  const q = (client, sql, args, array) => client.query({ text: sql, values: args.map(v => (v === undefined ? null : v)), ...(array && { rowMode: 'array' }) });
  return {
    kind: 'postgres', pool,
    async get(sql, ...args) { return (await q(pool, sql, args)).rows[0] ?? null; },
    async all(sql, ...args) { return (await q(pool, sql, args)).rows; },
    async run(sql, ...args) { return { changes: (await q(pool, sql, args)).rowCount ?? 0 }; },
    /** Rows as arrays, for a query builder that maps them itself */
    async arrays(sql, args) { return (await q(pool, sql, args, true)).rows; },
    /** One transaction. first: statements that run before the others and are not in the result (locks, assertions) */
    async batch(statements, { rows = false, first = [] } = {}) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        for (const [sql, args] of first) await q(c, sql, args);
        const out = [];
        for (const [sql, args] of statements) { const r = await q(c, sql, args, rows === 'array'); out.push(rows ? r.rows : r.rowCount); }
        await c.query('COMMIT'); return out;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    },
    close: () => pool.end(),
  };
}
export const returnsRows = sql => RETURNING.test(sql);
