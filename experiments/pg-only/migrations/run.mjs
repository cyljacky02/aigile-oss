// Experiment 4: the same migration scenarios for
//   A        hand-written PostgreSQL files, src/ runner without the translator (native-runner.mjs)
//   C        drizzle-kit writes, the official drizzle-orm migrator executes (0.45.4 "stable" and 1.0.0-rc.6 "rc")
//   hybrid   drizzle-kit writes, the A runner executes
// PASS / FAIL describe the option as a user would get it. Custom code that C needs is in this file and named in the scenario.
import fs from 'node:fs'; import path from 'node:path'; import assert from 'node:assert/strict'; import { execSync } from 'node:child_process'; import { pathToFileURL } from 'node:url';
import { HERE, ROOT, NATIVE, VERSIONS, emptySchema, poolFor, check, results, save, code } from '../lib/lab.mjs'; import { load } from '../lib/kit.mjs';
import { pgFingerprint, diff } from '../../db-architecture/lib/fingerprint.mjs'; import { listMigrations } from '../../../src/migrations.js'; import { migrate as runNative } from './native-runner.mjs';
import { migrateSafely } from './drizzle-safe.mjs'; import { CHANGES, ROWS, ROWS_NOW } from './changes.mjs'; import { author, OBJECTS } from './author.mjs';

const SCHEMA = fs.readFileSync(NATIVE, 'utf8'), FROZEN = listMigrations(path.join(HERE, 'native/migrations')), number = i => String(52 + i).padStart(3, '0');
const authored = { stable: author('stable'), rc: author('rc') }, sleep = ms => new Promise(r => setTimeout(r, ms));
/** Released program versions, straight from git */
const RELEASES = ['v1.0.6', 'v2.0.0', 'v2.1.0'];
for (const tag of RELEASES) { const dir = path.join(HERE, '.tmp/releases', tag); if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); execSync(`git -C "${ROOT}" archive ${tag} src migrations package.json | tar -x -C "${dir}"`); } }
const released = async (tag, db) => { const { openPgDb } = await import(pathToFileURL(path.join(HERE, '.tmp/releases', tag, 'src/db-pg.js')).href), log = console.log; console.log = () => {}; try { await (await openPgDb(db.url, { schema: db.schema, legacyProjects: false, max: 1 })).close(); } finally { console.log = log; } };

// ---- the systems. files(n): what a program with the first n changes ships; migrate(db, shipped)
const handSchema = n => CHANGES.slice(0, n).reduce((s, c) => c.schema(s), SCHEMA);
const numbered = (list, sqlOf) => list.map((c, i) => ({ name: `${number(i)}_${c.name}.sql`, sql: sqlOf(c, i) }));
const A = { key: 'A', files: (n, extra = []) => ({ schema: handSchema(n), files: [...FROZEN, ...numbered(CHANGES.slice(0, n), c => c.sql), ...extra.map((e, i) => ({ name: `09${i}_${e.name}.sql`, sql: e.sql }))] }), migrate: (db, f, pool = db.pool) => runNative(pool, f), adopt: null };
const hybrid = flavour => { const a = authored[flavour], sql = c => a.tidy(c.sql).replaceAll('"public".', '');
  // glue: the generated file is copied to migrations/NNN_name.sql; NOT NULL gets its UPDATE by hand; tables for a new installation come from `drizzle-kit export`
  return { key: 'hybrid ' + flavour, flavour, files: (n, extra = [], { raw } = {}) => { if (![0, CHANGES.length].includes(n)) return { schema: OBJECTS, tables: null, files: [...FROZEN, ...numbered(a.changes.slice(0, n), (c, i) => (raw ? '' : CHANGES[i].before ?? '') + '\n' + sql(c))].concat(extra.map((e, i) => ({ name: `09${i}_${e.name}.sql`, sql: e.sql }))) };
      return { schema: OBJECTS, tables: a.tidy(n ? a.exported : a.base[1].sql).replaceAll('"public".', '').replace(/^/, OBJECTS.split(';')[0] + ';\n'), files: [...FROZEN, ...numbered(a.changes.slice(0, n), (c, i) => (raw ? '' : CHANGES[i].before ?? '') + '\n' + sql(c)), ...extra.map((e, i) => ({ name: `09${i}_${e.name}.sql`, sql: e.sql }))] }; },
    migrate: (db, f, pool = db.pool) => runNative(pool, f), adopt: null }; };
const C = async flavour => { const a = authored[flavour], { drizzle } = await load(flavour, 'drizzle-orm/node-postgres'), { migrate } = await load(flavour, 'drizzle-orm/node-postgres/migrator'), { readMigrationFiles } = await load(flavour, 'drizzle-orm/migrator');
  const files = (n, extra = [], { raw, asGenerated } = {}) => a.folder([...a.base, ...a.changes.slice(0, n).map((c, i) => ({ ...c, sql: (raw ? '' : CHANGES[i].before ? CHANGES[i].before + '\n--> statement-breakpoint\n' : '') + c.sql })), ...extra.map((e, i) => a.extra(e.name, e.sql, i + 1))].map(m => (asGenerated ? m : { ...m, sql: m.sql.replaceAll('"public".', '') })));
  const run = (db, folder, pool = db.pool, more = {}) => migrate(drizzle({ client: pool }), { migrationsFolder: folder, migrationsSchema: db.schema, ...more });
  return { key: 'C ' + flavour, flavour, files, migrate: run,
    /** Custom baseline: an existing site already has the tables, so record the base migrations as applied */
    async adopt(db) { const base = readMigrationFiles({ migrationsFolder: files(0) }); await run(db, a.folder([])).catch(() => {});
      const has = (await db.all("SELECT to_regclass('__drizzle_migrations') AS t"))[0].t; if (!has) await db.pool.query('CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)');
      for (const m of base) await db.pool.query(flavour === 'rc' ? 'INSERT INTO __drizzle_migrations (hash, created_at, name, applied_at) VALUES ($1, $2, $3, now())' : 'INSERT INTO __drizzle_migrations (hash, created_at) VALUES ($1, $2)', flavour === 'rc' ? [m.hash, m.folderMillis, m.name] : [m.hash, m.folderMillis]); },
    init: (db, folder) => run(db, folder, db.pool, { init: true }) }; };

/** C with everything we would have to write around it (drizzle-safe.mjs) */
const safe = async flavour => { const c = await C(flavour), { drizzle } = await load(flavour, 'drizzle-orm/node-postgres'), { migrate } = await load(flavour, 'drizzle-orm/node-postgres/migrator'), { readMigrationFiles } = await load(flavour, 'drizzle-orm/migrator');
  return { ...c, key: 'C+own ' + flavour, adopt: null, migrate: (db, folder, pool = db.pool) => migrateSafely(pool, { schemaName: db.schema, drizzle, migrate, readMigrationFiles, folder, baseline: 3, old: A.files(0) }) }; };

const probes = { // what each change must do to the data that is already there
  nickname: async db => assert.equal((await db.all("SELECT nickname FROM participants WHERE id = 'h1'"))[0].nickname, ''), nickname_index: async db => assert.equal((await db.all("SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_participants_nickname'")).length, 1),
  release_check: db => assert.rejects(db.all('UPDATE cards SET is_release = 2'), { code: '23514' }), template_unique: db => assert.rejects(db.all("INSERT INTO project_templates (id, workspace_id, name, visibility, statuses_json) VALUES ('t2', 'default', 'A', 'open', '[]')"), { code: '23505' }),
  log_card_fk: db => assert.rejects(db.all("INSERT INTO card_log (card_seq, at, by_id, via, text) VALUES (999, '', '', '', '')"), { code: '23503' }), audit_target: async db => { assert.equal((await db.all("SELECT target_id FROM audit_log WHERE action = 'x'"))[0].target_id, ''); await assert.rejects(db.all('UPDATE audit_log SET target_id = NULL'), { code: '23502' }); },
  notice_body: async db => assert.equal((await db.all('SELECT body FROM account_notices'))[0].body, 'keep me'), nickname_data: async db => assert.equal((await db.all("SELECT nickname FROM participants WHERE id = 'h1'"))[0].nickname, 'amy'),
};
const facts = async db => { const f = await pgFingerprint(db.all); return Object.fromEntries(Object.entries(f).filter(([k]) => !/schema_migrations|drizzle/.test(k))); };
const same = (want, got) => { const d = diff(want, got), bad = [...d.missing.map(x => '- ' + x), ...d.extra.map(x => '+ ' + x), ...d.changed]; assert.deepEqual(bad.slice(0, 6), []); return `${Object.keys(want).length} facts`; };
const site = async (version, rows = ROWS_NOW) => { const db = await emptySchema(version); await released('v2.1.0', db); for (const r of rows) await db.pool.query(r); return db; };
const ALL = CHANGES.length;

for (const version of VERSIONS) for (const s of [A, await C('stable'), await C('rc'), await safe('stable'), await safe('rc'), hybrid('stable'), hybrid('rc')].filter(s => !process.env.EVAL_SYSTEM || s.key.startsWith(process.env.EVAL_SYSTEM))) {
  const g = `${s.key} ${version}`, isC = s.key.startsWith('C'), using = async (make, work) => { const db = await make(); try { return await work(db); } finally { await db.close(); } };
  await using(() => emptySchema(version), async db => { await check(g, 'new installation = today\'s production catalog', async () => { await s.migrate(db, s.files(0)); return using(() => site(version, []), async prod => same(await facts(prod), await facts(db))); }); await check(g, 'running it again changes nothing', async () => { const before = await facts(db); await s.migrate(db, s.files(0)); same(before, await facts(db)); }); });
  if (s.key === 'C stable') await using(() => emptySchema(version), db => check(g, 'new installation in a schema other than public, SQL exactly as generated', async () => { await s.migrate(db, s.files(0, [], { asGenerated: true })); }));
  await using(() => site(version), async db => {
    await check(g, 'existing site at 051: works without extra code', async () => { await s.migrate(db, s.files(1)); await probes.nickname(db); });
    if (s.key === 'C rc') await using(() => site(version), other => check(g, 'existing site at 051: official migrate({ init: true })', async () => { const r = await s.init(other, s.files(1)); if (r) throw new Error(JSON.stringify(r)); await probes.nickname(other); }));
    if (s.adopt) await check(g, 'existing site at 051: works with custom baseline code', async () => { await s.adopt(db); await s.migrate(db, s.files(1)); await probes.nickname(db); });
    for (let n = 2; n <= ALL; n++) { const c = CHANGES[n - 1];
      if (c.before && s.key !== 'A') await check(g, `${c.kind}: file exactly as generated, table has NULL rows`, async () => { await s.migrate(db, s.files(n, [], { raw: true })); });
      await check(g, `${c.kind}${c.before && s.key !== 'A' ? ', UPDATE added by hand' : c.rename && s.key !== 'A' ? ' (question answered "rename")' : ''}`, async () => { await s.migrate(db, s.files(n)); await probes[c.name](db); }); }
    await check(g, 'schema_migrations keeps its 51 rows and records the new changes', async () => { const names = (await db.all('SELECT name FROM schema_migrations ORDER BY name')).map(r => r.name); assert.ok(FROZEN.every(f => names.includes(f.name))); assert.equal(names.length, FROZEN.length + ALL, `${names.length} rows, new changes are recorded elsewhere`); });
    await check(g, 'upgraded site = new installation with the same changes', () => using(() => emptySchema(version), async fresh => { await s.migrate(fresh, s.files(ALL)); return same(await facts(fresh), await facts(db)); }));
    const bad = [{ name: 'bad', sql: isC ? 'CREATE TABLE half (id INTEGER);\n--> statement-breakpoint\nALTER TABLE no_such_table ADD COLUMN x TEXT;' : 'CREATE TABLE half (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;' }], good = [{ name: 'bad', sql: 'CREATE TABLE half (id INTEGER);' }];
    await check(g, 'failure in the middle leaves nothing; fixed file then works', async () => { await assert.rejects(s.migrate(db, s.files(ALL, bad))); assert.equal((await db.all("SELECT to_regclass('half') AS t"))[0].t, null, 'half table stays'); await s.migrate(db, s.files(ALL, good)); await db.all('SELECT * FROM half'); });
    await check(g, 'older version of the program refuses the newer database', async () => { await assert.rejects(s.migrate(db, s.files(2)), undefined, 'it started without an error'); });
    await check(g, 'released 2.1.0 (from git) refuses the newer database', async () => { await assert.rejects(released('v2.1.0', db), undefined, 'it started without an error'); });
  });
  await using(() => site(version), db => check(g, 'a branch merged late: its migration is older than one that is already applied', async () => { if (s.adopt) await s.adopt(db);
    if (isC) { const a = authored[s.flavour], late = { ...a.extra('late', 'CREATE TABLE late (id INTEGER);', 1) }, early = a.extra('zz_early', 'CREATE TABLE early (id INTEGER);', 5); const f = list => a.folder([...a.base, ...list].map(m => ({ ...m, sql: m.sql.replaceAll('"public".', '') }))); await s.migrate(db, f([early])); await s.migrate(db, f([late, early])); }
    else { const f = names => ({ ...s.files(0), tables: null, files: [...FROZEN, ...names.map(n => ({ name: n + '.sql', sql: `CREATE TABLE ${n.slice(4)} (id INTEGER);` }))] }); await s.migrate(db, f(['053_early'])); await s.migrate(db, f(['052_late', '053_early'])); }
    assert.ok((await db.all("SELECT to_regclass('late') AS t"))[0].t, 'skipped without a message'); }));
  for (const [what, make] of [['a new installation', () => emptySchema(version)], ['an upgrade with 8 changes', () => site(version)]]) await using(make, db => check(g, `two processes start ${what} at the same moment (5 tries)`, async () => {
    if (/upgrade/.test(what)) { if (s.adopt) await s.adopt(db); const [one, two] = [poolFor(version, db.schema, 2), poolFor(version, db.schema, 2)]; try { await Promise.all([one, two].map(p => p.query('SELECT 1'))); const r = await Promise.allSettled([s.migrate(db, s.files(ALL), one), s.migrate(db, s.files(ALL), two)]), no = r.filter(x => x.status === 'rejected'); if (no.length) throw new Error(`${no.length} of 2 failed: ${no[0].reason.cause?.message ?? no[0].reason.message}`); } finally { await one.end(); await two.end(); } return; }
    for (let i = 0; i < 5; i++) await using(make, async fresh => { const pools = [poolFor(version, fresh.schema, 2), poolFor(version, fresh.schema, 2)]; try { await Promise.all(pools.map(p => p.query('SELECT 1'))); const f = s.files(0), r = await Promise.allSettled(pools.map(p => s.migrate(fresh, f, p))), no = r.filter(x => x.status === 'rejected'); if (no.length) throw new Error(`${no.length} of 2 failed: ${no[0].reason.cause?.message ?? no[0].reason.message}`); } finally { await Promise.all(pools.map(p => p.end())); } }); }));
  for (const tag of RELEASES) await using(() => emptySchema(version), async db => { await released(tag, db); for (const r of ROWS) await db.pool.query(r); const had = (await db.all('SELECT COUNT(*) AS n FROM schema_migrations'))[0].n;
    await check(g, `site last run with ${tag} jumps to the newest version`, async () => {
      if (s.adopt) { if (Number(had) < FROZEN.length) await assert.doesNotReject(s.migrate(db, s.files(ALL)), undefined); await s.adopt(db); }
      await s.migrate(db, s.files(ALL)); const text = (await db.all("SELECT nickname, (SELECT COUNT(*) FROM messages) AS m, (SELECT COUNT(*) FROM cards) AS c FROM participants WHERE id = 'h1'"))[0]; assert.deepEqual([text.nickname, Number(text.m), Number(text.c)], ['amy', 1, 1]);
      return using(() => emptySchema(version), async fresh => { await s.migrate(fresh, s.files(ALL)); return `from ${had} applied migrations, ${same(await facts(fresh), await facts(db))}`; }); });
    if (s.adopt && Number(had) < FROZEN.length) await using(() => emptySchema(version), async again => { await released(tag, again); for (const r of ROWS) await again.pool.query(r); await check(g, `site last run with ${tag}: old runner to 051 first, then baseline, then Drizzle (two migration systems)`, async () => { await runNative(again.pool, A.files(0)); await s.adopt(again); await s.migrate(again, s.files(ALL)); await probes.nickname_data(again); }); }); });
}
if (!process.env.EVAL_SYSTEM) save('migrations.json', { notes: { stable: authored.stable.notes, rc: authored.rc.notes }, generated: Object.fromEntries(['stable', 'rc'].map(f => [f, Object.fromEntries(authored[f].changes.map(c => [c.name, c.sql.trim()]))])), results });
const table = {}; for (const r of results) { const v = r.group.slice(-4), s = r.group.slice(0, -5); (table[r.name] ??= {})[s] = [table[r.name][s], r.status === 'PASS' ? v + ' ok' : v + ' FAIL'].filter(Boolean).join(' '); }
if (!process.env.EVAL_SYSTEM) save('migrations.txt', Object.entries(table).map(([n, by]) => n + '\n' + Object.entries(by).map(([s, r]) => `    ${s.padEnd(14)} ${/FAIL/.test(r) ? (/ok/.test(r) ? r : 'FAIL') : 'PASS'}`).join('\n')).join('\n') + '\n');
