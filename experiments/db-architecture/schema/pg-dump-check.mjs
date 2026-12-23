// A check that does not use lib/fingerprint.mjs: pg_dump of production against pg_dump of a database Drizzle Kit built.
// Run migrations/drizzle-kit.mjs first (it writes the migration folders).
import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres'; import { migrate } from 'drizzle-orm/node-postgres/migrator'; import { openPgDb } from '../../../src/db-pg.js'; import { PG_URLS } from '../lib/lab.mjs';
const admin = new pg.Client({ connectionString: PG_URLS.pg17 }); await admin.connect(); const url = n => { const u = new URL(PG_URLS.pg17); u.pathname = '/' + n; return u.href; };
const dir = '.tmp/dump-mig'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); for (const d of fs.readdirSync('.tmp/kit/pg').filter(d => /_(collation|init|delivery_triggers)$/.test(d))) fs.cpSync('.tmp/kit/pg/' + d, dir + '/' + d, { recursive: true });
const dump = n => execFileSync('docker', ['exec', 'aigile-eval-pg17', 'pg_dump', '-U', 'postgres', '-s', '--no-owner', '-N', 'drizzle', n], { encoding: 'utf8' }).split('\n').map(l => l.trim().replace(/,$/, '')).filter(l => l && !/^(--|SET|SELECT pg_catalog|\\)/.test(l));
for (const n of ['dump_prod', 'dump_kit']) { await admin.query(`DROP DATABASE IF EXISTS ${n}`); await admin.query(`CREATE DATABASE ${n}`); }
await (await openPgDb(url('dump_prod'), { legacyProjects: false, max: 1 })).close(); const pool = new pg.Pool({ connectionString: url('dump_kit') }); await migrate(drizzle({ client: pool }), { migrationsFolder: dir }); await pool.end();
const count = l => l.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map()), a = count(dump('dump_prod')), b = count(dump('dump_kit'));
const only = (x, y) => [...x].filter(([l, n]) => (y.get(l) || 0) !== n).map(([l]) => l); const p = only(a, b), k = only(b, a);
console.log('lines', a.size, b.size, 'only/different in production', p.length, 'in Drizzle', k.length); console.log(p.slice(0, 14).join('\n')); console.log('---'); console.log(k.slice(0, 14).join('\n'));
for (const n of ['dump_prod', 'dump_kit']) await admin.query(`DROP DATABASE ${n} WITH (FORCE)`); await admin.end();
