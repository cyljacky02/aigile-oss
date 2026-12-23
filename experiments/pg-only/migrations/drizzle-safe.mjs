// What we would write and own around the official drizzle-orm migrator so that option C is as safe as today's runner.
// The old runner and the 51 old files stay, for sites that are not at 051 yet.
import { migrate as runOld } from './native-runner.mjs';
const LOCK_ID = 4_236_900, MARK = '052_drizzle.sql'; // the mark makes a released 2.1.0 refuse this database
export async function migrateSafely(pool, { schemaName, drizzle, migrate, readMigrationFiles, folder, baseline, old }) { // baseline: how many migrations describe the state after 051
  const isNew = !(await pool.query("SELECT to_regclass('participants') AS t")).rows[0].t;
  if (!isNew && !(await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [MARK])).rowCount) await runOld(pool, old).catch(e => { if (!e.message.includes(MARK)) throw e; }); // the other process was faster
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK_ID]); // for the session: migrate() opens its own transaction on this connection
    const local = readMigrationFiles({ migrationsFolder: folder }), byName = !!local[0].name, key = m => (byName ? m.name : m.hash);
    const existing = (await c.query("SELECT to_regclass('participants') AS t")).rows[0].t, table = (await c.query("SELECT to_regclass('__drizzle_migrations') AS t")).rows[0].t;
    if (existing && !table) { // a site from before Drizzle: the base is already there
      await c.query('BEGIN'); await c.query(`CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint${byName ? ', name text, applied_at timestamptz DEFAULT now()' : ''})`);
      for (const m of local.slice(0, baseline)) await c.query(`INSERT INTO __drizzle_migrations (hash, created_at${byName ? ', name' : ''}) VALUES ($1, $2${byName ? ', $3' : ''})`, [m.hash, m.folderMillis, ...(byName ? [m.name] : [])]);
      await c.query('COMMIT');
    }
    const done = async () => (table || existing ? (await c.query(`SELECT ${byName ? 'name' : 'hash'} AS key FROM __drizzle_migrations`)).rows.map(r => r.key) : []);
    const known = new Set(local.map(key)), unknown = (await done()).filter(k => !known.has(k)); if (unknown.length) throw new Error(`This database has migrations this program does not know: ${unknown.join(', ')}`);
    await migrate(drizzle({ client: c }), { migrationsFolder: folder, migrationsSchema: schemaName });
    const applied = new Set((await c.query(`SELECT ${byName ? 'name' : 'hash'} AS key FROM __drizzle_migrations`)).rows.map(r => r.key)), skipped = local.filter(m => !applied.has(key(m))); if (skipped.length) throw new Error(`${skipped.length} migration was skipped because it is older than the last applied one`);
    await c.query("INSERT INTO schema_migrations (name, applied_at) VALUES ($1, '') ON CONFLICT DO NOTHING", [MARK]);
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { await c.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {}); c.release(); }
}
