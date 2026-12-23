// Alternative A: Drizzle Kit writes the migrations, the official drizzle-orm migrators apply them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { drizzle as nodeSqlite } from 'drizzle-orm/node-sqlite';
import { migrate as migrateSqlite } from 'drizzle-orm/node-sqlite/migrator';
import { drizzle as d1Drizzle } from 'drizzle-orm/d1';
import { migrate as migrateD1 } from 'drizzle-orm/d1/migrator';
import { drizzle as pgDrizzle } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import { HERE, ROOT, SCHEMA, PLATFORMS, emptyD1, emptyPg, openPlatform, check, writeResults } from '../lib/lab.mjs';
import { sqliteFingerprint, pgFingerprint, diff } from '../lib/fingerprint.mjs';
import { NOCASE_COLLATION } from '../../../src/sql-pg.js';
import { FIXTURE, snapshot, triggerWorks } from './fixture.mjs';

const work = path.join(HERE, '.tmp/kit'); fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
const kit = (...args) => { const r = spawnSync(process.execPath, [path.join(HERE, 'node_modules/drizzle-kit/bin.js'), ...args], { cwd: HERE, encoding: 'utf8' }); if (r.status) throw new Error(r.stdout + r.stderr); return r.stdout + r.stderr; };

// ---- author the same history for both dialects
const steps = {
  sqlite: [
    ['nickname', s => s.replace('\tprojects: text().default("").notNull(),\n},', '\tprojects: text().default("").notNull(),\n\tnickname: text().default("").notNull(),\n},')],
    ['nickname_index', s => s.replace('index("idx_participants_owner")', 'index("idx_participants_nickname").on(table.nickname),\nindex("idx_participants_owner")')],
    ['rebuild_messages', s => s.replace('\ttext: text().notNull(),\n\treply_to', '\ttext: text().default("").notNull(),\n\treply_to')],
    ['rebuild_cards', s => s.replace(/(sqliteTable\("cards", \{[\s\S]*?)title: text\(\)\.notNull\(\)/, '$1title: text().default("").notNull()')],
  ],
  pg: [
    ['nickname', s => s.replace(/(pgTable\("participants", \{[\s\S]*?)\n\}/, "$1\n\tnickname: text().default(sql`''`).notNull(),\n}")],
    ['nickname_index', s => s.replace('index("idx_participants_owner")', 'index("idx_participants_nickname").on(table.nickname),\n\tindex("idx_participants_owner")')],
    ['rebuild_messages', s => s.replace(/(pgTable\("messages", \{[\s\S]*?)\ttext: text\(\)\.notNull\(\)/, "$1\ttext: text().default(sql`''`).notNull()")],
    ['rebuild_cards', s => s.replace(/(pgTable\("cards", \{[\s\S]*?)title: text\(\)\.notNull\(\)/, "$1title: text().default(sql`''`).notNull()")],
  ],
};
const triggerSql = {
  sqlite: SCHEMA.slice(SCHEMA.indexOf('-- BEGIN SQLITE DELIVERY TRIGGERS'), SCHEMA.indexOf('-- END SQLITE DELIVERY TRIGGERS')).split(/(?<=^END;)/m).filter(s => /CREATE TRIGGER/.test(s)),
  pg: [fs.readFileSync(path.join(ROOT, 'src/flow-delivery-pg.sql'), 'utf8')],
};
const folders = {}, generated = {};
for (const dialect of ['sqlite', 'pg']) {
  const out = path.join(work, dialect), file = path.join(work, `schema.${dialect}.ts`);
  let source = fs.readFileSync(path.join(HERE, `a-drizzle/schema.${dialect}.ts`), 'utf8');
  const write = () => fs.writeFileSync(file, source);
  let stamp = 0;
  const generate = (name, ...extra) => {
    write();
    const before = new Set(fs.existsSync(out) ? fs.readdirSync(out) : []);
    kit('generate', '--dialect', dialect === 'pg' ? 'postgresql' : 'sqlite', '--schema', file, '--out', out, '--name', name, ...extra);
    const dir = fs.readdirSync(out).find(d => !before.has(d));
    if (!dir) throw new Error(`drizzle-kit generated nothing for ${name}`);
    const ordered = `202612230000${String(stamp++).padStart(2, '0')}_${name}`; // one second apart, so the order is stable
    fs.renameSync(path.join(out, dir), path.join(out, ordered));
    return path.join(out, ordered, 'migration.sql');
  };
  if (dialect === 'pg') fs.writeFileSync(generate('collation', '--custom'), NOCASE_COLLATION + ';'); // must exist before the first table
  generate('init');
  fs.writeFileSync(generate('delivery_triggers', '--custom'), triggerSql[dialect].join('\n--> statement-breakpoint\n'));
  const base = fs.readdirSync(out);
  for (const [name, edit] of steps[dialect]) {
    const next = edit(source); assert.notEqual(next, source, name); source = next;
    generated[`${dialect}/${name}`] = fs.readFileSync(generate(name), 'utf8');
  }
  fs.writeFileSync(generate('data', '--custom'), "UPDATE participants SET nickname = lower(name) WHERE kind = 'human';");
  folders[dialect] = { out, base, all: fs.readdirSync(out).sort() };
}
fs.mkdirSync(path.join(HERE, 'results/generated'), { recursive: true });
for (const [name, sql] of Object.entries(generated)) fs.writeFileSync(path.join(HERE, 'results/generated', name.replace('/', '-') + '.sql'), sql.trim() + '\n');

/** A folder holding only some of the migrations: what an older or newer program version ships. */
let copy = 0;
const release = (dialect, names, extra = {}) => {
  const dir = path.join(work, `release-${++copy}`); fs.mkdirSync(dir);
  for (const n of names) fs.cpSync(path.join(folders[dialect].out, n), path.join(dir, n), { recursive: true });
  for (const [n, sql] of Object.entries(extra)) { fs.mkdirSync(path.join(dir, n)); fs.writeFileSync(path.join(dir, n, 'migration.sql'), sql); }
  return dir;
};
const named = (dialect, ...parts) => folders[dialect].all.filter(n => folders[dialect].base.includes(n) || parts.some(p => n.endsWith('_' + p)));

async function open(platform, production) {
  if (production) {
    const p = await openPlatform(platform), all = (sql, ...a) => p.db.all(sql, ...a);
    return { ...p, all, run: sql => p.db.run(sql), raw: sql => (p.native.sqlite ? p.native.sqlite.exec(sql) : p.native.pool ? p.native.pool.query(sql) : p.native.d1.prepare(sql).run()), migrate: migrator(p.native) };
  }
  if (platform === 'sqlite') { const sqlite = new DatabaseSync(':memory:'); return { all: async sql => sqlite.prepare(sql).all(), run: async sql => sqlite.prepare(sql).run(), migrate: migrator({ sqlite }), close: async () => sqlite.close() }; }
  if (platform === 'd1') { const { d1, close } = await emptyD1(); return { all: async sql => (await d1.prepare(sql).all()).results, run: async sql => d1.prepare(sql).run(), migrate: migrator({ d1 }), close }; }
  const e = await emptyPg(platform); return { all: async sql => (await e.pool.query(sql)).rows, run: sql => e.pool.query(sql), migrate: migrator({ pool: e.pool }), close: e.close, pool: e.pool };
}
function migrator({ sqlite, d1, pool }) {
  return async (migrationsFolder, more = {}) => {
    if (sqlite) return migrateSqlite(nodeSqlite({ client: sqlite }), { migrationsFolder, ...more });
    if (d1) return migrateD1(d1Drizzle(d1), { migrationsFolder, ...more });
    const schema = (await pool.query('SELECT current_schema() AS s')).rows[0].s;
    return migratePg(pgDrizzle({ client: pool }), { migrationsFolder, migrationsSchema: schema, ...more });
  };
}
/** What Aigile would have to write itself: mark the base migrations as applied on a site that already has the tables. */
async function baseline(db, dialect) {
  const { readMigrationFiles } = await import('drizzle-orm/migrator');
  const files = readMigrationFiles({ migrationsFolder: release(dialect, folders[dialect].base) });
  await db.migrate(release(dialect, [], {})).catch(() => {}); // creates the empty tracking table
  for (const f of files) await db.run(`INSERT INTO "__drizzle_migrations" ("hash", "created_at", "name", "applied_at") VALUES ('${f.hash}', ${f.folderMillis}, '${f.name}', ${dialect === 'pg' ? 'now()' : "'2026-12-23'"})`);
}

for (const platform of PLATFORMS) {
  const dialect = platform.startsWith('pg') ? 'pg' : 'sqlite', g = `A drizzle-kit ${platform}`;
  const fingerprint = db => (dialect === 'pg' ? pgFingerprint : sqliteFingerprint)(db.all);

  // 1 fresh
  const fresh = await open(platform, false);
  try {
    await check(g, 'fresh install equals the production schema (corrected schema + hand-written trigger migration)', async () => {
      await fresh.migrate(release(dialect, folders[dialect].base));
      const prod = await openPlatform(platform);
      try {
        const want = await fingerprint({ all: (...a) => prod.db.all(...a) }), d = diff(want, await fingerprint(fresh));
        const ignore = k => /schema_migrations/.test(k);
        const bad = [...d.missing, ...d.changed].filter(k => !ignore(k));
        assert.deepEqual(bad.slice(0, 5), []);
        return `${Object.keys(want).length} facts compared`;
      } finally { await prod.close(); }
    });
    await check(g, 'repeated execution is a no-op', async () => { const before = await fingerprint(fresh); await fresh.migrate(release(dialect, folders[dialect].base)); assert.deepEqual(await fingerprint(fresh), before); });
  } finally { await fresh.close(); }

  // 2 existing site
  const site = await open(platform, true);
  try {
    for (const sql of FIXTURE) await site.run(sql);
    const before = await snapshot(site.all);
    await check(g, 'existing site: migrate works without extra code', async () => { await site.migrate(release(dialect, folders[dialect].base)); });
    await check(g, 'existing site: official init marks the base as applied when later migrations ship too', async () => {
      const r = await site.migrate(release(dialect, folders[dialect].all), { init: true }); assert.equal(r, undefined, JSON.stringify(r)); });
    await check(g, 'existing site: base marked as applied by custom baseline code', async () => { await baseline(site, dialect); await site.migrate(release(dialect, folders[dialect].base)); assert.deepEqual(await snapshot(site.all), before); });
    await check(g, 'add column', async () => { await site.migrate(release(dialect, named(dialect, 'nickname'))); assert.deepEqual(await snapshot(site.all), before); await site.all('SELECT nickname FROM participants'); });
    await check(g, 'add index', async () => { await site.migrate(release(dialect, named(dialect, 'nickname', 'nickname_index'))); assert.deepEqual(await snapshot(site.all), before); });
    const oldColumn = named(dialect, 'nickname', 'nickname_index');
    await check(g, 'downgrade protection: older program refuses a newer database', async () => { let refused = false; await site.migrate(release(dialect, named(dialect, 'nickname'))).catch(() => { refused = true; }); assert.ok(refused, 'older migration folder was accepted without an error'); });
    await check(g, 'downgrade protection: the released 2.1.0 program refuses a database Drizzle has upgraded', async () => {
      const unknown = (await site.all('SELECT name FROM schema_migrations')).filter(r => !fs.existsSync(path.join(ROOT, 'migrations', r.name)));
      assert.ok(unknown.length, 'schema_migrations does not show the new migrations, so 2.1.0 starts'); });
    await check(g, 'failed migration leaves nothing behind and can be repeated', async () => {
      const bad = { '20261223000050_bad': 'CREATE TABLE half (id INTEGER);\n--> statement-breakpoint\nALTER TABLE no_such_table ADD COLUMN x TEXT;' };
      await assert.rejects(async () => site.migrate(release(dialect, oldColumn, bad)));
      await assert.rejects(async () => site.all('SELECT * FROM half'), undefined, 'half-applied table is still there');
      await site.migrate(release(dialect, oldColumn, { '20261223000050_bad': 'CREATE TABLE half (id INTEGER);' })); await site.all('SELECT * FROM half');
    });
    await check(g, 'data migration', async () => { await site.migrate(release(dialect, [...oldColumn, ...folders[dialect].all.filter(n => n.endsWith('_data'))])); assert.equal((await site.all("SELECT nickname FROM participants WHERE id = 'h1'"))[0].nickname, 'amy'); });
  } finally { await site.close(); }

  // 3 rebuilds, each on its own copy
  for (const table of ['messages', 'cards']) {
    const db = await open(platform, true);
    try {
      for (const sql of FIXTURE) await db.run(sql);
      await baseline(db, dialect); const before = await snapshot(db.all);
      await db.migrate(release(dialect, named(dialect, 'nickname', 'nickname_index')));
      const ok = await check(g, `rebuild ${table}: generated migration runs`, async () => { await db.migrate(release(dialect, named(dialect, 'nickname', 'nickname_index', 'rebuild_' + table))); });
      await check(g, `rebuild ${table}: no data lost`, async () => { assert.deepEqual(await snapshot(db.all), before); return ok ? '' : 'rolled back'; });
      if (table === 'cards') await check(g, 'rebuild cards: triggers still work afterwards', async () => { assert.ok(ok, 'migration did not run'); assert.ok(await triggerWorks(db.all, db.run), 'no delivery was queued'); });
    } finally { await db.close(); }
  }
  if (dialect === 'sqlite') { // the generated rebuild of messages, after somebody fixes the error above by dropping the view first
    const db = await open(platform, true);
    try {
      for (const sql of FIXTURE) await db.run(sql);
      await baseline(db, dialect); const before = await snapshot(db.all);
      const dir = release(dialect, named(dialect, 'nickname', 'nickname_index'), { '20261223000090_messages': 'DROP VIEW pending_response_messages;--> statement-breakpoint\n' + generated['sqlite/rebuild_messages'] });
      await check(g, 'rebuild messages, view dropped by hand: cascading rows survive', async () => { await db.migrate(dir); const after = await snapshot(db.all); if (after.cascadingChildren !== before.cascadingChildren) throw new Error(`committed, human_intro_notices ${before.cascadingChildren} -> ${after.cascadingChildren}`); });
    } finally { await db.close(); }
  }
  // 4 two processes start together (PostgreSQL only: SQLite and D1 have one writer / one deploy)
  if (dialect === 'pg') {
    const db = await open(platform, false);
    try { await check(g, 'two programs migrating at the same moment', async () => { const f = release(dialect, folders[dialect].base); const r = await Promise.allSettled([db.migrate(f), db.migrate(f)]); const bad = r.filter(x => x.status === 'rejected'); if (bad.length) throw new Error(`${bad.length} of 2 failed: ${bad[0].reason.cause?.message || bad[0].reason.message}`); }); }
    finally { await db.close(); }
  }
}
writeResults('migrations-drizzle-kit');
