// Kysely's own Migrator, judged separately: could it replace the production runner?
// It is given the same SQL files through a small custom provider, since the shipped FileMigrationProvider only loads .js/.ts.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sql } from 'kysely';
import { Migrator } from 'kysely/migration';
import { MIGRATIONS, PLATFORMS, emptyD1, emptyPg, openPlatform, statementsForD1, check, writeResults } from '../lib/lab.mjs';
import { listMigrations } from '../../../src/migrations.js';
import { ddlToPg } from '../../../src/sql-pg.js';
import { cleanSql } from '../../../scripts/migrate.js';
import { nativeKysely } from '../b-kysely/native-dialects.mjs';
import { FIXTURE, snapshot } from './fixture.mjs';

const shipped = Object.fromEntries(listMigrations(MIGRATIONS).map(f => [f.name, f.sql]));
const run = async (platform, native, files) => {
  const db = nativeKysely(native);
  const provider = { getMigrations: async () => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, { up: async tx => { for (const s of statementsForD1(platform.startsWith('pg') ? ddlToPg(text) : cleanSql(text))) await sql.raw(s).execute(tx); } }])) };
  const { error } = await new Migrator({ db, provider }).migrateToLatest();
  if (error) throw error;
};
for (const platform of PLATFORMS) {
  const g = `B' kysely Migrator ${platform}`;
  const site = await openPlatform(platform), all = s => site.db.all(s);
  // baseline by hand, otherwise migration 001 runs again
  const mark = async () => { await run(platform, site.native, {}); for (const n of Object.keys(shipped)) await site.db.run('INSERT INTO kysely_migration (name, timestamp) VALUES (?, ?)', n, '2026-12-23'); };
  try {
    for (const s of FIXTURE) await site.db.run(s);
    const before = await snapshot(all);
    await check(g, 'existing site: migrate works without extra code', async () => { await run(platform, site.native, shipped); });
    await check(g, 'existing site: history copied into kysely_migration by custom code', async () => { await all('SELECT 1 FROM kysely_migration LIMIT 1').catch(() => {}); await site.db.run('DELETE FROM kysely_migration'); await mark(); await run(platform, site.native, shipped); assert.deepEqual(await snapshot(all), before); });
    const one = { ...shipped, '052_nickname.sql': "ALTER TABLE participants ADD COLUMN nickname TEXT NOT NULL DEFAULT '';" };
    await check(g, 'add column, then repeat', async () => { await run(platform, site.native, one); await run(platform, site.native, one); await all('SELECT nickname FROM participants'); });
    await check(g, 'downgrade protection: older program refuses a newer database', async () => { await assert.rejects(run(platform, site.native, shipped), /052_nickname/); });
    await check(g, 'downgrade protection: the released 2.1.0 program refuses an upgraded database', async () => { assert.ok((await all('SELECT name FROM schema_migrations')).some(r => !(r.name in shipped)), 'schema_migrations does not show the new migration, so 2.1.0 starts'); });
    await check(g, 'failed migration leaves nothing behind and can be repeated', async () => {
      await assert.rejects(run(platform, site.native, { ...one, '060_bad.sql': 'CREATE TABLE half (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;' }));
      await assert.rejects(all('SELECT * FROM half'), undefined, 'half-applied table is still there');
      await run(platform, site.native, { ...one, '060_bad.sql': 'CREATE TABLE half (id INTEGER);' });
    });
  } finally { await site.close(); }
  if (platform.startsWith('pg')) {
    const e = await emptyPg(platform), files = { '001_a.sql': 'CREATE TABLE a (id INTEGER);' };
    try { await check(g, 'two programs migrating at the same moment', async () => { await Promise.all([run(platform, { pool: e.pool }, files), run(platform, { pool: e.pool }, files)]); }); } finally { await e.close(); }
  }
}
writeResults('migrations-kysely-migrator');
