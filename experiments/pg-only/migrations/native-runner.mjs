// Option A: src/db-pg.js migratePg() without the translator. Files are PostgreSQL SQL; schema.sql is run again after an upgrade, as today.
import { planMigrations, versionOf, MigrationError } from '../../../src/migrations.js';
const LOCK_ID = 4_236_900;
export async function migrate(pool, { schema, files, tables = null }) { // tables: only for the hybrid, CREATE TABLE statements that a new installation runs once
  const c = await pool.connect(); let current = 'connect';
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    const fresh = !(await c.query("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'participants'")).rowCount;
    const applied = fresh ? [] : (await c.query('SELECT name FROM schema_migrations')).rows.map(r => r.name), plan = planMigrations({ fresh, applied, files });
    if (plan.unknown.length) throw new MigrationError(`This database has migrations this program does not know: ${plan.unknown.join(', ')}`);
    const mark = name => c.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, new Date().toISOString()]);
    for (const f of plan.apply) { current = f.name; await c.query(f.sql); await mark(f.name); }
    current = 'schema.sql'; if (fresh && tables) await c.query(tables); await c.query(schema);
    for (const name of plan.mark) await mark(name);
    await c.query('COMMIT'); return { fresh, applied: plan.apply.map(f => f.name), version: versionOf([...applied, ...plan.mark, ...plan.apply.map(f => f.name)]) };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e instanceof MigrationError ? e : new MigrationError(`${current}: ${e.message}`); } finally { c.release(); }
}
