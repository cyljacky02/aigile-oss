// Alternatives B, C and D: hand-written SQL files applied by the production runner (src/migrations.js, src/db-pg.js, scripts/migrate.js).
// Same history and same checks as drizzle-kit.mjs.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { HERE, MIGRATIONS, SCHEMA, PLATFORMS, applyD1Steps, emptyD1, emptyPg, openPlatform, check, writeResults } from '../lib/lab.mjs';
import { sqliteFingerprint, pgFingerprint, diff } from '../lib/fingerprint.mjs';
import { listMigrations, migrateNode } from '../../../src/migrations.js';
import { migratePg } from '../../../src/db-pg.js';
import { FIXTURE, snapshot, triggerWorks } from './fixture.mjs';

const work = path.join(HERE, '.tmp/existing'); fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true });
const tableSql = (schema, name) => new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\n\\);`).exec(schema)[0];
const once = (s, a, b) => { assert.equal(s.split(a).length, 2, a); return s.replace(a, () => b); };

// ---- what a developer writes: one SQL file, the same change in schema.sql, and a pg/ file only for the rebuilds
const withNickname = once(SCHEMA, "  wake_at INTEGER NOT NULL DEFAULT 0", "  nickname TEXT NOT NULL DEFAULT '',\n  wake_at INTEGER NOT NULL DEFAULT 0");
const withIndex = once(withNickname, 'CREATE INDEX IF NOT EXISTS idx_participants_owner', 'CREATE INDEX IF NOT EXISTS idx_participants_nickname ON participants (nickname);\nCREATE INDEX IF NOT EXISTS idx_participants_owner');
const messagesNext = once(tableSql(SCHEMA, 'messages'), '  text TEXT NOT NULL,', "  text TEXT NOT NULL DEFAULT '',");
const cardsNext = once(tableSql(SCHEMA, 'cards'), '  title TEXT NOT NULL,', "  title TEXT NOT NULL DEFAULT '',");
const newTable = (sql, name) => once(sql, `CREATE TABLE IF NOT EXISTS ${name}`, `CREATE TABLE ${name}_new`);
const files = {
  '052_nickname.sql': "ALTER TABLE participants ADD COLUMN nickname TEXT NOT NULL DEFAULT '';",
  '053_nickname_index.sql': 'CREATE INDEX IF NOT EXISTS idx_participants_nickname ON participants (nickname);',
  '054_nickname_data.sql': "UPDATE participants SET nickname = lower(name) WHERE kind = 'human';",
  // schema.sql runs after every upgrade, so the view, triggers and indexes dropped here come back by themselves
  '055_messages.sql': `PRAGMA defer_foreign_keys = ON;
DROP VIEW pending_response_messages;
CREATE TABLE keep_intro AS SELECT * FROM human_intro_notices;
${newTable(messagesNext, 'messages')}
INSERT INTO messages_new SELECT * FROM messages;
DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;
INSERT INTO human_intro_notices SELECT * FROM keep_intro;
DROP TABLE keep_intro;`,
  // Deferred checks are not enough here: dropping cards counts one violation per child row and renaming does not take it back.
  // So nothing may point at cards while it is dropped: park the children and the self references, then put them back.
  '056_cards.sql': `DROP TRIGGER flow_deliver_card_created;
DROP TRIGGER flow_deliver_card_updated;
DROP TRIGGER flow_deliver_review;
CREATE TABLE keep_links AS SELECT * FROM card_links;
CREATE TABLE keep_attachments AS SELECT * FROM card_attachments;
CREATE TABLE keep_parents AS SELECT seq, parent_seq, release_card_seq FROM cards WHERE parent_seq IS NOT NULL OR release_card_seq IS NOT NULL;
DELETE FROM card_links;
DELETE FROM card_attachments;
UPDATE cards SET parent_seq = NULL, release_card_seq = NULL WHERE seq IN (SELECT seq FROM keep_parents);
${newTable(cardsNext, 'cards')}
INSERT INTO cards_new SELECT * FROM cards;
DROP TABLE cards;
ALTER TABLE cards_new RENAME TO cards;
UPDATE cards SET parent_seq = (SELECT k.parent_seq FROM keep_parents k WHERE k.seq = cards.seq), release_card_seq = (SELECT k.release_card_seq FROM keep_parents k WHERE k.seq = cards.seq) WHERE seq IN (SELECT seq FROM keep_parents);
INSERT INTO card_links SELECT * FROM keep_links;
INSERT INTO card_attachments SELECT * FROM keep_attachments;
DROP TABLE keep_links;
DROP TABLE keep_attachments;
DROP TABLE keep_parents;`,
};
const pgFiles = { '055_messages.sql': "ALTER TABLE messages ALTER COLUMN text SET DEFAULT '';", '056_cards.sql': "ALTER TABLE cards ALTER COLUMN title SET DEFAULT '';" };
// A rebuild without those precautions: what somebody who does not know the traps would write
const careless = `DROP VIEW pending_response_messages;\n${newTable(messagesNext, 'messages')}\nINSERT INTO messages_new SELECT * FROM messages;\nDROP TABLE messages;\nALTER TABLE messages_new RENAME TO messages;`;

const schemaFor = names => {
  let s = names.includes('053_nickname_index.sql') ? withIndex : names.includes('052_nickname.sql') ? withNickname : SCHEMA;
  if (names.includes('055_messages.sql')) s = once(s, tableSql(SCHEMA, 'messages'), messagesNext);
  if (names.includes('056_cards.sql')) s = once(s, tableSql(SCHEMA, 'cards'), cardsNext);
  return s;
};
let copy = 0;
const release = (names, extra = {}) => {
  const dir = path.join(work, `release-${++copy}`); fs.cpSync(MIGRATIONS, dir, { recursive: true });
  for (const n of names) { fs.writeFileSync(path.join(dir, n), files[n]); if (pgFiles[n]) fs.writeFileSync(path.join(dir, 'pg', n), pgFiles[n]); }
  for (const [n, sql] of Object.entries(extra)) fs.writeFileSync(path.join(dir, n), sql);
  return { dir, schema: schemaFor(names) };
};
const migrator = ({ sqlite, d1, pool }) => async ({ dir, schema }) => {
  if (sqlite) return migrateNode(sqlite, { schema, dir });
  if (pool) return migratePg(pool, { schema, dir });
  const all = async sql => (await d1.prepare(sql).all()).results; // the same three questions scripts/migrate.js asks
  const tables = (await all("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('participants', 'schema_migrations')")).map(r => r.name);
  return applyD1Steps(d1, { fresh: !tables.includes('participants'), applied: tables.includes('schema_migrations') ? (await all('SELECT name FROM schema_migrations')).map(r => r.name) : [], files: listMigrations(dir), schema });
};
async function open(platform, production) {
  if (production) { const p = await openPlatform(platform); return { all: (s, ...a) => p.db.all(s, ...a), run: s => p.db.run(s), migrate: migrator(p.native), close: p.close }; }
  if (platform === 'sqlite') { const sqlite = new DatabaseSync(':memory:'); return { all: async s => sqlite.prepare(s).all(), migrate: migrator({ sqlite }), close: async () => sqlite.close() }; }
  if (platform === 'd1') { const { d1, close } = await emptyD1(); return { all: async s => (await d1.prepare(s).all()).results, migrate: migrator({ d1 }), close }; }
  const e = await emptyPg(platform); return { all: async s => (await e.pool.query(s)).rows, migrate: migrator({ pool: e.pool }), close: e.close };
}

for (const platform of PLATFORMS) {
  const pgLike = platform.startsWith('pg'), g = `BCD existing runner ${platform}`, fingerprint = db => (pgLike ? pgFingerprint : sqliteFingerprint)(db.all);
  const every = Object.keys(files), base = release([]);
  const fresh = await open(platform, false), upgraded = await open(platform, true);
  try {
    await check(g, 'fresh install', async () => { await fresh.migrate(release(every)); });
    await check(g, 'repeated execution is a no-op', async () => { const before = await fingerprint(fresh); await fresh.migrate(release(every)); assert.deepEqual(await fingerprint(fresh), before); });
    await check(g, 'fresh install and upgraded site end with the same structure', async () => { await upgraded.migrate(release(every)); const want = await fingerprint(fresh), d = diff(want, await fingerprint(upgraded)); assert.deepEqual([...d.missing, ...d.extra, ...d.changed].slice(0, 5), []); return `${Object.keys(want).length} facts compared`; });
  } finally { await fresh.close(); await upgraded.close(); }

  const site = await open(platform, true);
  try {
    for (const sql of FIXTURE) await site.run(sql);
    const before = await snapshot(site.all), n = more => ({ ...before, history: before.history + more });
    await check(g, 'existing site: migrate works without extra code', async () => { await site.migrate(base); assert.deepEqual(await snapshot(site.all), before); });
    await check(g, 'add column', async () => { await site.migrate(release(['052_nickname.sql'])); assert.deepEqual(await snapshot(site.all), n(1)); await site.all('SELECT nickname FROM participants'); });
    const two = ['052_nickname.sql', '053_nickname_index.sql'];
    await check(g, 'add index', async () => { await site.migrate(release(two)); assert.deepEqual(await snapshot(site.all), n(2)); });
    await check(g, 'downgrade protection: older program refuses a newer database', async () => { await assert.rejects(site.migrate(release(['052_nickname.sql'])), /053_nickname_index/); });
    await check(g, 'downgrade protection: the released 2.1.0 program refuses an upgraded database', async () => { await assert.rejects(site.migrate(base), /052_nickname/); });
    await check(g, 'failed migration leaves nothing behind and can be repeated', async () => {
      await assert.rejects(site.migrate(release(two, { '060_bad.sql': 'CREATE TABLE half (id INTEGER);\nALTER TABLE no_such_table ADD COLUMN x TEXT;' })));
      await assert.rejects(site.all('SELECT * FROM half'), undefined, 'half-applied table is still there');
      await site.migrate(release(two, { '060_bad.sql': 'CREATE TABLE half (id INTEGER);' })); await site.all('SELECT * FROM half');
    });
    await check(g, 'data migration', async () => { await site.migrate(release([...two, '054_nickname_data.sql'], { '060_bad.sql': 'CREATE TABLE half (id INTEGER);' })); assert.equal((await site.all("SELECT nickname FROM participants WHERE id = 'h1'"))[0].nickname, 'amy'); });
  } finally { await site.close(); }

  for (const table of ['messages', 'cards']) {
    const db = await open(platform, true);
    try {
      for (const sql of FIXTURE) await db.run(sql);
      const before = await snapshot(db.all), name = table === 'messages' ? '055_messages.sql' : '056_cards.sql';
      const ok = await check(g, `rebuild ${table}: hand-written migration runs`, async () => { await db.migrate(release([name])); });
      await check(g, `rebuild ${table}: no data lost`, async () => { assert.deepEqual(await snapshot(db.all), { ...before, history: before.history + (ok ? 1 : 0) }); });
      if (table === 'cards') await check(g, 'rebuild cards: triggers still work afterwards', async () => { assert.ok(await triggerWorks(db.all, db.run), 'no delivery was queued'); });
    } finally { await db.close(); }
  }
  if (!pgLike) {
    const db = await open(platform, true);
    try { for (const sql of FIXTURE) await db.run(sql); const before = await snapshot(db.all);
      await check(g, 'careless rebuild of messages is stopped before it loses cascading rows', async () => { await db.migrate(release([], { '055_messages.sql': careless })).catch(() => {}); const after = await snapshot(db.all); if (after.cascadingChildren !== before.cascadingChildren) throw new Error(`committed, human_intro_notices ${before.cascadingChildren} -> ${after.cascadingChildren}`); });
    } finally { await db.close(); }
  } else {
    const db = await open(platform, false);
    try { await check(g, 'two programs migrating at the same moment', async () => { const f = release([]); await Promise.all([db.migrate(f), db.migrate(f)]); }); } finally { await db.close(); }
  }
}
writeResults('migrations-existing-runner');
