// What each library needs from node:sqlite. Run it on every supported Node version:
//   docker run --rm -v "$PWD/../..":/repo -w /repo/experiments/db-architecture node:22.13.0-alpine node --experimental-strip-types drivers/node-sqlite.mjs
import assert from 'node:assert/strict';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const rows = [], UNIQUE = e => { if (/UNIQUE/.test(e.message + e.cause?.message)) return true; throw e; };
const check = async (name, fn) => { let status = 'PASS', note = ''; try { await fn(); } catch (e) { status = 'FAIL'; note = (e.cause?.message ?? e.message).split('\n')[0]; } rows.push({ node: process.version, name, status, note }); console.log(process.version, status, name, note); };
const open = () => { const db = new DatabaseSync(':memory:'); db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE)"); return db; };
console.log(process.version, 'StatementSync has', ['columns', 'setReturnArrays', 'iterate'].map(m => `${m}:${m in StatementSync.prototype}`).join(' '));

await check('production adapter calls (prepare, run, all, exec)', () => { const db = open(); db.exec('BEGIN'); db.prepare('INSERT INTO t (v) VALUES (?)').run('a'); db.exec('COMMIT'); assert.equal(db.prepare('SELECT v FROM t').get().v, 'a'); });
const { drizzle } = await import('drizzle-orm/node-sqlite'), { sql } = await import('drizzle-orm'), { sqliteTable, integer, text } = await import('drizzle-orm/sqlite-core');
const t = sqliteTable('t', { id: integer().primaryKey(), v: text().notNull() });
await check('drizzle-orm/node-sqlite: select', async () => { const db = open(); db.exec("INSERT INTO t (v) VALUES ('a')"); assert.deepEqual(await drizzle({ client: db }).select().from(t), [{ id: 1, v: 'a' }]); });
await check('drizzle-orm/node-sqlite: insert returning', async () => { assert.deepEqual(await drizzle({ client: open() }).insert(t).values({ v: 'a' }).returning(), [{ id: 1, v: 'a' }]); });
await check('drizzle-orm/node-sqlite: raw run', () => { drizzle({ client: open() }).run(sql`INSERT INTO t (v) VALUES ('a')`); });
await check('drizzle-orm/node-sqlite: awaited writes in transaction(async …) roll back together', async () => {
  const db = open(), orm = drizzle({ client: db });
  await assert.rejects(async () => orm.transaction(async tx => { await tx.insert(t).values({ v: 'a' }); await tx.insert(t).values({ v: 'a' }); }), UNIQUE);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 0, 'the first row stayed');
});
const { Kysely, DummyDriver, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler } = await import('kysely');
await check('kysely compile + production adapter calls', () => { const db = open(), k = new Kysely({ dialect: { createAdapter: () => new SqliteAdapter(), createDriver: () => new DummyDriver(), createIntrospector: x => new SqliteIntrospector(x), createQueryCompiler: () => new SqliteQueryCompiler() } });
  const q = k.insertInto('t').values({ v: 'a' }).returning('id').compile(); assert.equal(db.prepare(q.sql).get(...q.parameters).id, 1); });
const { nativeKysely } = await import('../b-kysely/native-dialects.mjs');
const { SqliteDialect: NodeSqlite } = await import('kysely-node-sqlite'), third = await import('kysely-sqlite');
const dialects = { 'official SqliteDialect + 8-line shim': db => nativeKysely({ sqlite: db }), 'kysely-node-sqlite 1.1.0 (third party)': db => new Kysely({ dialect: new NodeSqlite({ database: db }) }), 'kysely-sqlite 0.2.0 (third party)': db => new Kysely({ dialect: new third.SqliteDialect({ database: db }) }) };
for (const [name, make] of Object.entries(dialects)) {
  await check(`kysely ${name}: insert returning, select`, async () => { const k = make(open()); assert.deepEqual((await k.insertInto('t').values({ v: 'a' }).returning('id').execute()).map(r => r.id), [1]); assert.equal((await k.selectFrom('t').selectAll().execute()).length, 1); });
  await check(`kysely ${name}: transaction rolls back`, async () => { const db = open(), k = make(db); await assert.rejects(k.transaction().execute(async tx => { await tx.insertInto('t').values({ v: 'a' }).execute(); await tx.insertInto('t').values({ v: 'a' }).execute(); }), UNIQUE); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 0); });
  await check(`kysely ${name}: a write by code that still uses the raw connection survives another request's rollback`, async () => {
    const db = open(), k = make(db); let release; const gate = new Promise(r => { release = r; });
    const tx = k.transaction().execute(async x => { await x.insertInto('t').values({ v: 'a' }).execute(); await gate; throw new Error('rollback'); }).then(() => null, e => e);
    await new Promise(r => setTimeout(r, 20)); db.prepare("INSERT INTO t (v) VALUES ('other request')").run(); release(); const end = await tx; if (end?.message !== 'rollback') throw end;
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM t WHERE v = 'other request'").get().n, 1, 'the other request lost its committed row');
  });
}
if (process.env.EVAL_OUT) { const fs = await import('node:fs'); fs.mkdirSync('results', { recursive: true }); fs.writeFileSync(`results/node-sqlite-${process.version}.json`, JSON.stringify(rows, null, 1) + '\n'); }
