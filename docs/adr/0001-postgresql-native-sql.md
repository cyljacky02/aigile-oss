# ADR 1: PostgreSQL only, with native SQL

| | |
| --- | --- |
| Platform (section 1) | **Decided** by the owner on 2026-12-23 |
| Database tooling (section 2) | **Proposed. Waiting for the owner's approval** |
| Evidence | [`experiments/pg-only`](https://github.com/cyljacky02/aigile-oss/tree/7a993910d998d9906f8e8d0c14fd030515d540f6/experiments/pg-only) at commit `7a99391`, on `cyljacky02/refactor/backend-modernization-phase-2` (do not delete that branch) |

## 1. Platform

Node.js is the only backend runtime and PostgreSQL the only database: 16 or later, 18 for new installations. SQLite, Cloudflare Workers, D1, Hyperdrive and the SQL translator are retired. Version 2.1.0 is the last one that supports them, and their sites move with `scripts/sqlite-to-pg.js` or `scripts/d1-to-pg.js`.

PostgreSQL 16 stays the minimum. It is what the project has always documented, and the code uses `pg_input_is_valid`, which starts with 16.

## 2. Database tooling

**Recommendation: native PostgreSQL SQL with generated types and a small SQL checker. Do not adopt Drizzle.** Confidence 0.8.

| Part | Choice | Status |
| --- | --- | --- |
| Schema ownership | `src/schema.sql` | In use |
| Query execution | SQL text through `pg` and our adapter (`get`, `all`, `run`, `batch`) | In use |
| Types | `src/db-tables.ts`, generated from the PostgreSQL catalog | In use |
| Writing migrations | By hand. Tests compare a fresh and an upgraded site, both structure and rows | In use |
| Running migrations | The existing runner: one transaction, a lock, refuses a newer database | In use |
| Checking SQL | A development tool of 242 lines that asks PostgreSQL about every SQL text it can find | **New, built after approval** |

### Why not Drizzle

The old objections about two dialects, SQLite rebuilds, Node 22.13 and Workers size are gone. These remain:

1. **It retires none of our code.** The 1,700 existing SQL texts stay for years, so the adapter, the guards and the runner stay too. Drizzle would be added on top.
2. **It does not check the SQL we have.** Its types only cover queries written with its builder. All 7 misspelled columns inside its own raw SQL fragments went unnoticed. We would need the checker anyway.
3. **Its migration tool is weaker where data is at risk.** An existing site cannot be adopted, an older program opens a newer database, and two servers starting together break. Fixing that took 84 lines of our own, and the old runner still has to stay. Without a terminal, a renamed column becomes "add a column, drop the old one".
4. **It opens a way around the restore lock.** A Drizzle query starts when it is awaited. If a developer forgets that, it can run after the guard has ended. The same mistake with `db.run` is stopped.
5. **Maturity.** 0.45.4 is the stable version. 1.0 has been a release candidate since April and still changes.

### What Drizzle does better

- The compiler catches 97% of injected mistakes in **new TypeScript code** while typing, and nobody here maintains that. Our checker runs in `npm run server:check` and CI.
- Filters that are put together at run time read better.
- It writes simple `ALTER TABLE` statements.

### The alternatives

| | Native SQL | Drizzle ORM, our runner | Drizzle ORM and Kit | Kit writes, our runner executes |
| --- | --- | --- | --- | --- |
| Migration scenarios on PostgreSQL 16, 17, 18 | All pass | Same runner | Fail without 84 lines of ours | All pass |
| Schema sources to maintain | 1 | 2 | 1, plus SQL for triggers, functions and a collation | 1, plus the same |
| Mistakes caught in new TypeScript | 421 of 436 | 97% | 97% | 97% |
| Mistakes caught in existing SQL | The same checker covers it | None | None | None |
| Our code retired | – | None | `schema.sql` tables only | `schema.sql` tables only |
| Our code added | 242 lines, development only | About 30, plus 164 to keep two schemas equal | About 114 | About 30 |
| New packages | None | 1 | 2 | 2 |
| Results and speed | Same as today | Same results, 0.04 to 0.7 ms slower | Same | Same |

Kysely was compared before and changes nothing here: it also leaves the existing SQL unchecked. PgTyped and SafeQL could replace our checker, but each failed on part of the code, such as JavaScript files or SQL put together from parts.

### How large the checker should be

| Variant | Lines | Caught, of 436 | Caught in unseen modules, of 378 | Missed by checker and tests, of 801 |
| --- | --- | --- | --- | --- |
| None | 0 | 22 | 0 | 58 |
| Prepare every text | 146 | 327 | 210 | 41 |
| + arguments | 205 | 411 | 295 | 13 |
| **+ result columns** | **242** | **421** | **320** | **8** |
| Full | 515 | 435 | 378 | 6 |

The third step catches a column missing from a `SELECT`, which otherwise gives `undefined` without an error. The last 273 lines find mistakes that already fail loudly. The checker covers 1,610 of 1,732 texts in 6 seconds. The rest are put together at run time and need a test.

### What speaks against this choice

- We own 242 lines built on the TypeScript compiler API, which TypeScript 7 may change. If the checker becomes a burden, it can be deleted without touching the product.
- The comparison is not perfectly fair: the injected mistakes are simple, and in JavaScript files types are often unknown, so the real catch rate is lower for both sides.
- Not tested: managed PostgreSQL, PgBouncer, and a code base fully converted to Drizzle.

Two reviewers from other model families got the same evidence without a recommendation. Both chose native SQL (0.84 and 0.75). One would build the full checker.

### Reopen this decision when

- the checker needs exceptions regularly or breaks with a TypeScript update, or
- most SQL is going to be rewritten in TypeScript within a year, or
- Drizzle 1.0 is final and its migrator adopts existing databases, locks, and refuses a newer one.

## 3. Consequences

- One runtime, one engine, one dialect, one schema file, one migration workflow.
- Application SQL keeps `?` for parameters. The adapter numbers them, because conditions are often put together from parts. That is the only thing it changes in a query.
- One server process per database. Writes take turns inside the server, which is slower when many people write at the same moment (about 380 instead of 1,380 messages per second with 20 people). This is the same with every option below. Two servers can still overwrite each other's changes ([#41](https://github.com/cyljacky02/aigile-oss/issues/41)).
- Nothing in this ADR has to be undone if the owner chooses Drizzle: it would start from `src/schema.sql` and keep the runner.

## 4. The owner's options

1. **Approve native SQL with the 242-line checker** (recommended).
2. Approve native SQL without a checker. Costs nothing, and the tests stay the only safety net for SQL mistakes.
3. Drizzle ORM for new TypeScript code, with `schema.sql` replaced by a Drizzle schema and our runner kept. Worth it if errors while typing matter most to you. The checker is still advisable for the existing SQL.
