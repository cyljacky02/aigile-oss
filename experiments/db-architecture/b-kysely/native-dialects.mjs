// Kysely with its own execution (not the compile-only wiring the prototype uses). Needed to judge the drivers and the Migrator.
import { Kysely, PostgresDialect, SqliteDialect } from 'kysely';
import { D1Dialect } from 'kysely-d1'; // third party, last release 2025-04

/** node:sqlite in the better-sqlite3 shape that Kysely's official SqliteDialect expects. columns() needs Node 22.16. */
export const nodeSqliteShim = db => ({
  close: () => db.close(),
  get inTransaction() { return db.isTransaction; },
  prepare(sql) {
    const s = db.prepare(sql);
    return { reader: s.columns().length > 0, all: p => s.all(...p), run: p => s.run(...p), iterate: p => s.iterate(...p) };
  },
});
export const nativeKysely = ({ sqlite, d1, pool }) => new Kysely({ dialect: sqlite ? new SqliteDialect({ database: nodeSqliteShim(sqlite) }) : d1 ? new D1Dialect({ database: d1 }) : new PostgresDialect({ pool }) });
