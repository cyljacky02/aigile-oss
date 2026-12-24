// PgBouncer 1.26.2 in front of PostgreSQL 16, 17, 18, session and transaction pooling: what breaks, and whose limit it is.
//   node pooler/run.mjs → results/pooler.json. Uses its own database evalpg_bouncer and its own PgBouncer container.
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres'; import { migrate } from 'drizzle-orm/node-postgres/migrator'; import { eq, sql } from 'drizzle-orm';
import { openPgDb } from '../../../src/db-pg.js'; import { app_settings, login_fails } from '../schema.ts';
import { open as openNative } from '../poc/native/db.ts'; import { open as openDrizzle } from '../poc/drizzle/db.ts';
import { kbPages as nativePages } from '../poc/native/kb-pages.ts'; import { kbPages as drizzlePages } from '../poc/drizzle/kb-pages.ts';
const HERE = path.resolve(import.meta.dirname, '..'), docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), sleep = ms => new Promise(r => setTimeout(r, ms));
const DIRECT = { pg16: 55416, pg17: 55417, pg18: 55418 }, NAME = 'aigile-eval-bouncer', PORT = 55432, DB = 'evalpg_bouncer', out = [];
const folder = path.join(HERE, '.tmp/kit'); if (!fs.existsSync(path.join(folder, 'meta'))) execFileSync('npx', ['drizzle-kit', 'generate', '--dialect=postgresql', '--schema=schema.ts', '--out=.tmp/kit', '--name=init'], { cwd: HERE, stdio: 'ignore' });
{ const f = fs.readdirSync(folder).find(n => n.endsWith('.sql')), p = path.join(folder, f), s = fs.readFileSync(p, 'utf8'); if (!s.includes('CREATE COLLATION')) fs.writeFileSync(p, `CREATE COLLATION IF NOT EXISTS nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false);--> statement-breakpoint\n` + s); }
const admin = async (port, text) => { const c = new pg.Client({ connectionString: `postgres://postgres:test@127.0.0.1:${port}/aigile_test` }); await c.connect(); try { return await c.query(text); } finally { await c.end(); } };
const fresh = async port => { await admin(port, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin(port, `CREATE DATABASE ${DB}`); };
const guard = pool => ({ pool, async batch([work]) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await work(c); await c.query('COMMIT'); return [r]; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } } });
async function bouncer(version, mode, extra = {}) {
  try { docker('rm', '-f', NAME); } catch { /* not running */ }
  const ip = docker('inspect', `aigile-eval-${version}`, '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}').trim();
  docker('run', '-d', '--name', NAME, '-p', `127.0.0.1:${PORT}:5432`, '-e', `DATABASE_URL=postgres://postgres:test@${ip}:5432/${DB}`, '-e', `POOL_MODE=${mode}`, '-e', 'AUTH_TYPE=scram-sha-256', '-e', `DEFAULT_POOL_SIZE=${mode === 'session' ? 45 : 3}`, '-e', 'SERVER_LOGIN_RETRY=1', '-e', 'MAX_CLIENT_CONN=300', ...Object.entries(extra).flatMap(([k, v]) => ['-e', `${k}=${v}`]), 'edoburu/pgbouncer:latest');
  const url = `postgres://postgres:test@127.0.0.1:${PORT}/${DB}`; for (let i = 0; ; i++) { try { const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 }); await c.connect(); await c.query('SELECT 1'); await c.end(); break; } catch (e) { if (i > 40) throw e; await sleep(250); } } return url;
}
const within = (p, ms = 20000) => Promise.race([p, sleep(ms).then(() => { throw new Error(`no answer after ${ms / 1000} s`); })]);
async function checks(where, version, url) {
  const direct = DIRECT[version], t = async (layer, name, work) => { let result = 'PASS', note = ''; try { note = (await within(work())) ?? ''; } catch (e) { result = 'FAIL'; note = (e.cause?.message ?? e.message).slice(0, 160); } out.push({ where, version, layer, name, result, note }); console.log(result, where, version, '|', layer, '|', name, note && '| ' + note); };
  const pool = max => { const p = new pg.Pool({ connectionString: url, max }); p.on('error', () => {}); return p; };
  await fresh(direct);
  await t('our runner', 'four servers start at once on an empty database', async () => { const all = await Promise.allSettled([1, 2, 3, 4].map(() => openPgDb(url, { max: 2 }))); for (const r of all) if (r.value) await r.value.close(); const bad = all.filter(r => r.reason); if (bad.length) throw new Error(`${bad.length} of 4 failed: ${bad[0].reason.message}`); });
  await t('our runner', 'start again, nothing to do', async () => { await (await openPgDb(url, { max: 2 })).close(); });
  for (const [arm, open, pages] of [['native', openNative, nativePages], ['drizzle', openDrizzle, drizzlePages]]) {
    const p = pool(20), db = open(guard(p)), q = pages(db);
    await t(arm, '600 reads and writes, 20 clients', async () => { await Promise.all(Array.from({ length: 600 }, (_, i) => (i % 3 ? q.pages('p' + i) : q.savePage({ id: `${arm}${i}`, project: 'p' }, { kind: 'topic', title: 't' + i, summary: '', body: 'b', sources: '[]', author_id: 'a', card_id: null, notices: '[]', updated_at: '2026' }, ['d'])))); const n = (await q.pages('p')).filter(x => x.id.startsWith(arm)).length; if (n !== 200) throw new Error(`${n} pages instead of 200`); });
    await t(arm, 'interactive transactions: 100 increments with FOR UPDATE', async () => {
      const key = 'n_' + arm; await p.query('INSERT INTO login_fails (username, count, last_at, locked_until) VALUES ($1, 0, 0, 0)', [key]);
      await Promise.all(Array.from({ length: 100 }, () => db.transaction(async tx => { if (arm === 'native') { const r = await tx.get('SELECT count FROM login_fails WHERE username = $1 FOR UPDATE', key); await tx.run('UPDATE login_fails SET count = $1 WHERE username = $2', r.count + 1, key); } else { const [r] = await tx.select().from(login_fails).where(eq(login_fails.username, key)).for('update'); await tx.update(login_fails).set({ count: r.count + 1 }).where(eq(login_fails.username, key)); } })));
      const n = Number((await p.query('SELECT count FROM login_fails WHERE username = $1', [key])).rows[0].count); if (n !== 100) throw new Error(`${n} instead of 100`); });
    await p.end();
  }
  { const p = pool(20), db = drizzle({ client: p });
    await t('drizzle', 'named statement, .prepare("name"), 300 executions', async () => { const s = db.select().from(app_settings).where(eq(app_settings.key, sql.placeholder('k'))).prepare('by_key'); await Promise.all(Array.from({ length: 300 }, (_, i) => s.execute({ k: 'k' + i }))); });
    await t('driver', 'pg query with a name, 300 executions', async () => { await Promise.all(Array.from({ length: 300 }, (_, i) => p.query({ name: 'n1', text: 'SELECT * FROM app_settings WHERE key = $1', values: ['k' + i] }))); });
    await p.end(); }
  await t('application', 'transaction-level advisory lock keeps others out (restore lock)', async () => { const p = pool(4); let inside = 0, most = 0; await Promise.all(Array.from({ length: 12 }, async () => { const c = await p.connect(); try { await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(764138, 1)'); most = Math.max(most, ++inside); await c.query('SELECT pg_sleep(0.01)'); inside--; await c.query('COMMIT'); } finally { c.release(); } })); await p.end(); if (most !== 1) throw new Error(`${most} at the same time`); });
  await t('application', 'session-level advisory lock keeps a second server out (server-lock.js)', async () => { const cs = []; for (let i = 0; i < 6; i++) { const c = new pg.Client({ connectionString: url }); c.on('error', () => {}); await c.connect(); cs.push(c); } try { const got = []; for (const c of cs.slice(0, 6)) got.push((await c.query('SELECT pg_try_advisory_lock(764139, 7) AS ok')).rows[0].ok); const n = got.filter(Boolean).length; if (n !== 1) throw new Error(`${n} of ${got.length} servers got the exclusive lock`); } finally { for (const c of cs) await c.end().catch(() => {}); } });
  await t('application', 'DATABASE_SCHEMA: search_path in the startup options', async () => { const c = await admin(direct, 'SELECT 1'); void c; const d = new pg.Client({ connectionString: `postgres://postgres:test@127.0.0.1:${direct}/${DB}` }); await d.connect(); await d.query('CREATE SCHEMA IF NOT EXISTS tenant'); await d.end(); const a = new pg.Pool({ connectionString: url, max: 6, options: '-c search_path=tenant' }), b = pool(6); a.on('error', () => {}); try { const seen = await Promise.all(Array.from({ length: 120 }, async (_, i) => { const r = (await (i % 2 ? a : b).query('SELECT current_schema() AS s, pg_sleep(0.002)')).rows[0].s; return r === (i % 2 ? 'tenant' : 'public'); })); const wrong = seen.filter(x => !x).length; if (wrong) throw new Error(`${wrong} of 120 queries ran in the wrong schema, without an error`); } finally { await a.end(); await b.end(); } });
  await fresh(direct);
  await t("Drizzle's migrator", 'four servers start at once on an empty database', async () => { const ps = [1, 2, 3, 4].map(() => pool(1)); const all = await Promise.allSettled(ps.map(p => migrate(drizzle({ client: p }), { migrationsFolder: folder }))); for (const p of ps) await p.end(); const bad = all.filter(r => r.reason); if (bad.length) throw new Error(`${bad.length} of 4 failed: ${(bad[0].reason.cause ?? bad[0].reason).message}`); });
}
for (const version of Object.keys(DIRECT)) {
  await checks('direct', version, `postgres://postgres:test@127.0.0.1:${DIRECT[version]}/${DB}`);
  for (const mode of ['session', 'transaction']) { await fresh(DIRECT[version]); await checks(`PgBouncer ${mode}`, version, await bouncer(version, mode)); }
}
{ // the setting that older PgBouncer versions (before 1.24) had by default
  await fresh(DIRECT.pg18); const url = await bouncer('pg18', 'transaction', { MAX_PREPARED_STATEMENTS: '0' }); await checks('PgBouncer transaction, max_prepared_statements=0', 'pg18', url); }
docker('rm', '-f', NAME); for (const port of Object.values(DIRECT)) await admin(port, `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
fs.writeFileSync(path.join(HERE, 'results/pooler.json'), JSON.stringify(out, null, 1));
