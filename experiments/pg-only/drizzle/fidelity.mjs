// Experiment 1: is a database built from the Drizzle schema the same as production? Two independent comparisons:
// the catalog facts of ../db-architecture/lib/fingerprint.mjs, and pg_dump --schema-only (run inside the server's own container).
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
import { VERSIONS, ROOT, NATIVE, emptySchema, nativeDb, check, results, save } from '../lib/lab.mjs'; import { FLAVOURS, kit, schemaFile, work, rel, migrationFiles } from '../lib/kit.mjs';
import { pgFingerprint, diff, summary } from '../../db-architecture/lib/fingerprint.mjs';
import { openPgDb } from '../../../src/db-pg.js';

const dump = db => execFileSync('docker', ['exec', `aigile-eval-${db.version}`, 'pg_dump', '-U', 'postgres', '-d', 'aigile_test', '--schema-only', '--no-owner', '-n', db.schema], { encoding: 'utf8', maxBuffer: 1e8 })
  .replaceAll(db.schema, 'S').split('\n').map(l => l.trim().replace(/,$/, '')).filter(l => l && !/^(--|SET|SELECT pg_catalog|\\)/.test(l));
const count = l => l.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map());
const only = (a, b) => [...a].filter(([l, n]) => (b.get(l) || 0) < n).map(([l]) => l);
const native = fs.readFileSync(NATIVE, 'utf8'), collation = /CREATE COLLATION[^;]*;/.exec(native)[0], triggers = fs.readFileSync(path.join(ROOT, 'src/flow-delivery-pg.sql'), 'utf8');
const detail = {};
/** What `drizzle-kit generate` writes for a schema file */
function generated(flavour, file, name) {
  const dir = work(flavour, name); fs.copyFileSync(file, path.join(dir, 'schema.ts'));
  const r = kit(flavour, 'generate', { schema: rel(flavour, path.join(dir, 'schema.ts')), out: rel(flavour, path.join(dir, 'out')) });
  const files = fs.existsSync(path.join(dir, 'out')) ? migrationFiles(flavour, path.join(dir, 'out')) : [];
  if (!files.length) throw new Error(`exit code ${r.status}, no migration: ${(r.err || r.out).split('\n').filter(l => !/Reading config|^\s+at /.test(l)).join(' ').slice(0, 300)}`);
  return fs.readFileSync(files[0].file, 'utf8');
}
for (const flavour of FLAVOURS) {
  const raw = path.join(work(flavour, 'raw-copy'), 'raw.ts'); fs.copyFileSync(path.join(path.dirname(path.dirname(raw)), 'pull/raw.ts'), raw);
  const build = async (sql, extra, version) => { const db = await emptySchema(version); try { await db.pool.query(extra ? collation : 'SELECT 1'); await db.pool.query(sql.replaceAll('--> statement-breakpoint', '')); if (extra) await db.pool.query(triggers); } catch (e) { await db.close(); throw e; } return db; };
  await check(flavour, 'pull output without corrections: generate and create it', async () => { const sql = generated(flavour, raw, 'fid-raw').replaceAll('"public".', ''); const db = await build(sql, false, 'pg17'), prod = await nativeDb('pg17'); try { const d = diff(await pgFingerprint(prod.all), await pgFingerprint(db.all)); detail[`${flavour} raw`] = summary(d); if (d.missing.length + d.changed.length) throw new Error(JSON.stringify(summary(d))); } finally { await db.close(); await prod.close(); } });
  let sql; await check(flavour, 'corrected schema: drizzle-kit generate', async () => { sql = generated(flavour, schemaFile(flavour), 'fid'); return `${sql.split('\n').length} lines, "public". written ${sql.split('"public".').length - 1} times`; });
  await check(flavour, 'generated SQL runs unchanged in a schema other than public (DATABASE_SCHEMA)', async () => { const db = await build(sql, true, 'pg17'); await db.close(); });
  const usable = sql.replaceAll('"public".', '');
  for (const version of VERSIONS) {
    const db = await build(usable, true, version), prod = await emptySchema(version), app = await openPgDb(prod.url, { schema: prod.schema, legacyProjects: false, max: 1 });
    try {
      await check(`${flavour} ${version}`, 'catalog equals production', async () => { const want = await pgFingerprint(prod.all), d = diff(want, await pgFingerprint(db.all)); detail[`${flavour} ${version}`] = d; if (d.missing.length + d.extra.length + d.changed.length) throw new Error(JSON.stringify(d)); return `${Object.keys(want).length} facts`; });
      await check(`${flavour} ${version}`, 'pg_dump --schema-only equals production', async () => { const a = count(dump(prod)), b = count(dump(db)), p = only(a, b), k = only(b, a); detail[`${flavour} ${version} pg_dump`] = { production: p, drizzle: k }; if (p.length + k.length) throw new Error(`${p.length} lines only in production, ${k.length} only in Drizzle: ${[...p.slice(0, 2), '|', ...k.slice(0, 2)].join(' ')}`); return `${a.size} distinct lines`; });
      await check(`${flavour} ${version}`, 'generating a second time writes nothing', async () => {
        const dir = work(flavour, 'again'); fs.copyFileSync(schemaFile(flavour), path.join(dir, 'schema.ts')); const config = { schema: rel(flavour, path.join(dir, 'schema.ts')), out: rel(flavour, path.join(dir, 'out')) };
        kit(flavour, 'generate', config); kit(flavour, 'generate', config); const n = migrationFiles(flavour, path.join(dir, 'out')).length; if (n !== 1) throw new Error(`${n} migrations after generating twice`); });
    } finally { await db.close(); await app.close(); await prod.close(); }
  }
}
save('fidelity.json', { results, detail });
