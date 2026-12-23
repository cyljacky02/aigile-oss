// Child process of guards/run.mjs: the server ends the connection of a running transaction.
import { VERSIONS, PG_URLS, admin } from '../lib/lab.mjs'; import { load } from '../lib/kit.mjs'; import pg from 'pg'; import { pgAdapter, typesFor } from '../../../src/db-pg-core.js';
const [kind, flavour, version] = process.argv.slice(2), name = `evalpg_lost_${process.pid}`;
const pool = new pg.Pool({ connectionString: PG_URLS[version], max: 2, types: typesFor(pg), application_name: name }); pool.on('error', () => {}); // like src/db-pg.js
setTimeout(() => admin(version, c => c.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name])), 400);
try {
  if (kind === 'batch') await pgAdapter(pool).batch([['SELECT pg_sleep(3)', []], ['SELECT 1', []]]);
  else { const { drizzle } = await load(flavour, 'drizzle-orm/node-postgres'), { sql } = await load(flavour, 'drizzle-orm'); await drizzle({ client: pool }).transaction(async tx => { await tx.execute(sql`select 1`); await new Promise(r => setTimeout(r, 1000)); await tx.execute(sql`select 2`); }); }
  console.log('no error?');
} catch (e) { console.log('error seen by the caller: ' + (e.cause?.message ?? e.message)); }
await new Promise(r => setTimeout(r, 200)); console.log('still alive, next query: ' + (await pool.query('SELECT 1 AS x')).rows[0].x); process.exit(0);
