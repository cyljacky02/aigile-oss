# Database architecture evaluation: Drizzle, Kysely or the existing code

Phase 2.0 of the backend modernization. Evaluated 2026-12-23 at `b7d7141` on `integrate/backend-modernization`. Nothing in `src/` or `migrations/` was changed.

**Superseded on 2026-12-23, kept as evidence:** PostgreSQL is now the only database and Node.js the only runtime ([decision](../agents/decisions.md)). Findings about SQLite, D1, Workers and `node:sqlite` no longer count for or against an option.

**Reproduce it:** the prototypes, tests and raw results are not on this branch. They are at commit [`dd3415c`](https://github.com/cyljacky02/aigile-oss/tree/dd3415c937544489ef4eaf85c723ed0633890be6/experiments/db-architecture) (`dd3415c937544489ef4eaf85c723ed0633890be6`) on the branch `cyljacky02/refactor/backend-modernization-phase-2`; its [README](https://github.com/cyljacky02/aigile-oss/blob/dd3415c937544489ef4eaf85c723ed0633890be6/experiments/db-architecture/README.md) has the commands. **Do not delete that branch:** no other branch contains the commit. Paths such as `shared/exec.ts` or `migrations/released-image.mjs` in this report are relative to that folder.

## 1. Recommendation

**Keep the existing database architecture and add generated types (alternative D). Do not adopt Drizzle. Keep Kysely as the only library worth adding, and decide on it after the next group of modules has moved to TypeScript.**

**Owner decision, 2026-12-23:** D is approved as the immediate direction, not necessarily as the final architecture. Drizzle and a new migration system are ruled out for this phase. Kysely as a compile-only query builder (B) stays open until step 2.5. Because AI coding agents write most of Aigile, compile-time SQL safety and long-term developer experience count as much as simple infrastructure and maintenance cost. The database architecture and the conventions for new code must be settled before this branch is merged into `main`; converting every existing statement is not required.

| Alternative | Eligible? | Why |
| --- | --- | --- |
| A. Drizzle ORM + Drizzle Kit | **No** | An older program opens a newer database without complaint. Existing sites cannot be upgraded without custom code. The generated SQLite rebuilds of `messages` and `cards` fail, or lose rows once the first error is fixed. Drizzle's `node:sqlite` driver needs Node 22.16; Aigile supports 22.13 |
| B. Kysely + generated types + existing migrations | Yes | Passes everything on all four databases. Adds one package and a second way to write queries |
| C. Drizzle ORM + existing migrations | Yes, with workarounds | Two kinds of query compile and pass on SQLite, then fail on PostgreSQL. Needs a corrected 1,089-line schema file and a release candidate |
| D. Existing architecture + generated types | **Yes, recommended as the first step** | Passes everything, adds 18 lines and no package |

Two numbers matter most:

- **All database infrastructure is 569 lines of code.** A query library could remove 53 of them (the query half of the PostgreSQL translator), and only after the last hand-written SQLite query is gone. Drizzle's drivers could also replace parts of the adapters, but the prototype needed 83 new lines to do that. There are 1,612 SQL statements in 55 files today, counted from the syntax tree; the older figure of about 1,280 is out of date.
- **Kysely and Drizzle catch 10 of 11 kinds of SQL mistake while compiling. The existing SQL with generated types catches 1.** This is the real benefit of a library. It costs a dependency and two query styles side by side for as long as the move takes. This evaluation first ranked type safety below simple infrastructure; with the owner's weighting above, these two numbers no longer settle D against B. Step 2.5 does.

The evaluation also found **two weak spots in the current product** (section 2). Neither is urgent; both should be fixed before more write-heavy modules move.

## 2. Weak spots found in the current product

Neither was changed here, because production behavior is out of scope.

1. **A careless SQLite or D1 table rebuild deletes related rows without an error.** Foreign keys stay on inside a migration, so `DROP TABLE messages` also deletes `human_intro_notices`. Reproduced with the production migration runner. No released migration does this today. Drizzle Kit's generated rebuild has the same fault ([drizzle-orm#5782](https://github.com/drizzle-team/drizzle-orm/issues/5782)).
2. **Nine writes go around the restore lock. The effect today is small.** The lock covers `db.run` and `db.batch`. A write that uses `RETURNING` goes through `db.get`, which is not covered: `cards.js:1418`, `core.js:4074`, `login.js:131` and `164`, `launcher.js:240`, `432`, `597`, `782` and `819`. Reproduced on all four databases.
   A restore can only begin on an empty site, so most of the nine have nothing to write to at that moment. Tested through the real application: with one card present the restore is refused (`NOT_EMPTY`), and on an empty site a failed-login counter was written after the restore had begun. That counter is not part of a backup. Reading the other call sites turned up no way to damage restored data. It still has to be closed before new modules rely on `RETURNING`. The workspace write fence in `workspace-write-node.js` has the same gap in its code; that one was read, not tested.

## 3. How it was tested

| Layer | What ran | Result |
| --- | --- | --- |
| Slices | The five operations on `node:sqlite`, D1, PostgreSQL 16 and 17. 300 random audit filters and 120 random card-timing filters per run, compared with the production SQL. The audit results are also compared with a plain JavaScript filter that uses no SQL | 214 checks pass, 6 fail. Four of the six are the lock gap in the current product (section 2), two are C's insert trap |
| The product's own tests | 34 test files with each alternative swapped into the real application by a loader hook, including sign-in, permissions, webhook delivery and backup | 17 of 17 runs pass every file |
| Workers | The real `worker.js` with each alternative, in local workerd | 17 of 17 pass |
| Migrations | The scenarios in section 6 on all four databases, with disposable copies of the full production schema | Results in section 6 |

The slices also ran on Linux (Alpine, Node 24, SQLite) with the same results.

D1, workerd and Hyperdrive were local emulation. **Hosted Cloudflare (D1, Hyperdrive, the deploy button) was NOT RUN**, because it needs an account and would deploy something.

All alternatives needed the same small change to pass the `RETURNING` test: the adapters must return rows from a transaction. It is in `shared/exec.ts` and `shared/restore-guard.ts`.

## 4. Driver compatibility

Versions tested: `drizzle-orm` and `drizzle-kit` 1.0.0-rc.6, `kysely` 0.29.10, `pg` 8.23.1, `wrangler` 4.177.0.

| | Drizzle | Kysely | Existing adapters |
| --- | --- | --- | --- |
| `node:sqlite`, Node 22.16+ | PASS, official driver | PASS, official SQLite dialect + 8-line shim, or compile only | PASS |
| `node:sqlite`, Node 22.13 | **FAIL**, `setReturnArrays` does not exist | Compile only: PASS. Shim: FAIL (`columns` does not exist) | PASS |
| D1 (local) | PASS, official driver | Compile only: PASS. As a driver: third party only | PASS |
| PostgreSQL 16, 17 | PASS, official driver | PASS, official dialect | PASS |
| Hyperdrive (local) | PASS | PASS | PASS |
| Hosted D1 and Hyperdrive | NOT RUN | NOT RUN | NOT RUN |

"Compile only" means Kysely produces the SQL text and the existing adapters run it. That is how B works, so it needs no third-party package.

Third-party Kysely packages, none of them recommended:

| Package | State |
| --- | --- |
| `kysely-d1` 0.4.0 | Last release April 2025. Refuses transactions and has no batch, so it cannot do slice 4 alone |
| `kysely-node-sqlite` 1.1.0 | Last release July 2025, 1 GitHub star. `INSERT … RETURNING` returns no rows |
| `kysely-sqlite` 0.2.0 | Works from Node 22.16, 2 GitHub stars |
| `kysely-codegen` 0.20.0 | Maintained, but reading SQLite needs the native `better-sqlite3`. From PostgreSQL it types every number as text-or-number and shows the hidden `rowid`. The 18-line generator replaces it |

Two traps for a gradual move, both reproduced:

- **Drizzle on `node:sqlite`:** `await` inside `transaction(async …)` is not atomic. The first row stays after the second fails. Drizzle's types reject this in TypeScript, but most of Aigile is still JavaScript.
- **Kysely's own SQLite driver:** while one request holds an open transaction, a write by code that still uses the raw connection becomes part of it. If that transaction rolls back, the other request loses its saved row. B avoids this because it never opens its own transaction.

## 5. Results for each slice

| Slice | D | B | C | A |
| --- | --- | --- | --- | --- |
| 1. Audit log | PASS | PASS | PASS | PASS |
| 2. Card timing | PASS | PASS | PASS | PASS |
| 3. Project templates | PASS | PASS | PASS | PASS |
| 4. Delivery queue, atomic, two workers | PASS | PASS | PASS after two workarounds | PASS |
| 5. Restore lock, including `RETURNING` | PASS with the adapter change | PASS with the adapter change | PASS with the adapter change | PASS with its own lock code |
| Product test files, SQLite / PostgreSQL 16 / 17 | 34 / 34 / 34 of 34 | 34 / 34 / 34 of 34 | 34 / 34 / 34 of 34 | 34 / 34 / 34 of 34 |
| Real Worker, D1 / Hyperdrive 16 / 17 | PASS | PASS | PASS | PASS |

C's two workarounds: Drizzle's SQLite dialect writes `on conflict ("table"."column")`, which PostgreSQL rejects. It also writes `null` for an automatic number that the code left out, which PostgreSQL rejects too, so every insert into the 11 tables with such a number has to list its columns. Neither the compiler nor a SQLite test shows this.

In A, one set of query code serves both databases only because the PostgreSQL schema is cast to the SQLite type. The cast hides differences such as the `rowid` column.

### Measurements

| | D | B | C | A |
| --- | --- | --- | --- | --- |
| Statements per operation | Same | Same | Same | Same, plus begin and commit |
| D1 rows read and written | Same | Same | Same | Same |
| SQLite query plans | Same | Same | Same | Same |
| CPU to build one query | 0.2–1.5 µs | 7–12 µs | 4–7 µs | 4–7 µs |
| Largest median delay against D | — | 0.27 ms | 0.23 ms | 0.08 ms |
| Worker size (gzip), 1,312 KiB today | +1 KiB | +72 KiB | +53 KiB | +100 KiB |
| Worker size (minified, gzip), 1,098 KiB today | +1 KiB | +35 KiB | +38 KiB | +70 KiB |

Speed does not separate the alternatives. Most of B's and C's delay on PostgreSQL is the prototype translating SQL on every call; the production adapter caches it.

### Which mistakes the compiler catches

| Mistake | D | B | A and C |
| --- | --- | --- | --- |
| Misspelled column or table, wrong type, missing required column, `NULL` where it is not allowed, unselected column, unchecked `LEFT JOIN` (9 cases) | Missed | Caught | Caught |
| Nullable column used as text | Caught | Caught | Caught |
| Misspelled column inside a raw SQL fragment | Missed | Missed | Missed |

The 11 cases are short examples chosen for this test, so the counts show which kinds are covered, not how many real bugs a library would stop. D finds misspelled names when a test runs the query, not while compiling. The product's test suite ran 1,722 different SQL texts on SQLite. 1,415 of them (82%) need only `?` changed to `$1` for PostgreSQL; 307 need a real translation, mostly `json_each` (188) and `LIKE` (121). A library would not remove those cases: the prototypes still write a separate `json_each` or `ANY` fragment for each database.

## 6. Schema and migrations

### What Drizzle Kit keeps

`drizzle-kit pull` on the current schema, then a new database built from the result:

| Lost or changed | SQLite | PostgreSQL | Can it be declared by hand? |
| --- | --- | --- | --- |
| Delivery triggers | 3 of 3 lost | 3 of 3 lost, and 3 functions | Only as a hand-written SQL migration |
| `COLLATE NOCASE` / `nocase` | Lost: `Amy` no longer matches `AMY` | Lost | Yes, with a custom column type |
| `COLLATE "C"` | — | 542 columns change, including `nocase` | Yes, with a custom column type, but text defaults must then be raw SQL |
| Composite `UNIQUE` (stops duplicate requests) | **6 lost, not reported before** | Kept | Yes |
| JSON text columns | 6 of them become parsed JSON | Kept | Yes |

After these corrections, a new database is identical to production on all four databases: 836 facts compared on SQLite and D1, 1,076 on PostgreSQL. As a second check that shares no code with the first, `pg_dump` of both PostgreSQL 17 databases gives the same 1,074 distinct lines. **So no alternative needs a schema redesign.** Triggers, collations and ordering can all stay.

Drizzle has no API for collations ([#638](https://github.com/drizzle-team/drizzle-orm/issues/638), open since 2023) or triggers ([#6693](https://github.com/drizzle-team/drizzle-orm/issues/6693)).

### Migration scenarios

| Scenario | A: Drizzle Kit | B, C, D: existing runner | Kysely Migrator (separate) |
| --- | --- | --- | --- |
| New installation | PASS | PASS | NOT RUN |
| Existing site, no extra code | **FAIL**, tables exist | PASS | **FAIL**, repeats 001 |
| Existing site, custom baseline code | PASS | Not needed | PASS |
| Add a column, add an index | PASS | PASS | PASS (column) |
| Rebuild a table with foreign keys, SQLite and D1 | **FAIL** as generated | PASS, hand-written | NOT RUN |
| The same rebuild written without care | **FAIL**, related rows deleted | **FAIL**, related rows deleted | NOT RUN |
| The same on PostgreSQL | PASS, generated `ALTER` | PASS, hand-written `ALTER` | NOT RUN |
| Data migration | PASS, hand-written | PASS, hand-written | NOT RUN |
| Failed migration leaves nothing behind | PASS | PASS | **FAIL** on SQLite and D1 |
| Repeated run | PASS | PASS | PASS |
| Older program refuses a newer database | **FAIL** | PASS | PASS |
| Released 2.1.0 refuses the upgraded database | **FAIL** | PASS | **FAIL** |
| The same with the published 2.1.0 Docker image, SQLite only | **FAIL**, starts normally | PASS, stops and names the unknown migration | NOT RUN |
| Two programs start together, PostgreSQL | **FAIL**, one crashes | PASS | PASS |
| Existing `schema_migrations` history | Kept, but no longer updated | Kept and updated | Kept, but no longer updated |

The Docker image check was made after the first version of this report (`migrations/released-image.mjs`). The real `scripts/migrate.js --local` was also run through the wrangler command line: 5 of 5 scenarios pass.

Four points about A:

- An older program is accepted because Drizzle's migrator only looks for local migrations that the database lacks (`getMigrationsToRun` in `drizzle-orm/migrator.utils.js`), never the other way round.
- Drizzle's own way to adopt an existing database (`init`) refuses when more than one migration ships. A site that skips a version always has more than one.
- The old runner and the table half of `sql-pg.js` have to stay as long as sites on older versions may upgrade. A adds a second migration system; it does not replace the first.
- The generated rebuilds stop on the view, the triggers or the foreign keys. After the view is dropped by hand, the rebuild of `messages` commits and the related rows are gone.

**Found in 2.2:** the hand-written rebuilds in this evaluation copied rows with `SELECT *`. On a site upgraded from 1.0, 13 tables (including `messages` and `cards`) have a different column order from `schema.sql`, so that copy puts values in the wrong columns. The tests here only used new databases and missed it. The working examples are now `scripts/fixtures/rebuild-messages.sql` and `rebuild-cards.sql`.

Rebuilding `cards` is hard for everyone: the working version is 18 statements that park the related rows first. The existing runner has one advantage, because it runs `schema.sql` after every upgrade and so restores triggers and views by itself.

### Developer workflow for one added column

| | A | B, C, D |
| --- | --- | --- |
| Edit | Two TypeScript schemas | `schema.sql` and one SQL file |
| Generate | `drizzle-kit generate` twice, one folder for each dialect | `generate-types.mjs`; C also rebuilds its Drizzle schema |
| Review | Two SQL files | One SQL file |
| PostgreSQL | Its own migration | Translated; 4 of 51 migrations needed a hand-written version |
| Drift protection | Comparing two schemas needs a new test | `generate-types.mjs --check`, `schema-test` |
| Deploy | New commands for Docker and D1 | Unchanged |

For an AI agent, B, C and D keep one readable SQL file as the source. Drizzle's API changed between 0.x and 1.0, so generated advice often targets the older one (an opinion, not measured).

## 7. Infrastructure before and after

Lines of code, without comments and blank lines.

| | Now | D | B | C | A |
| --- | --- | --- | --- | --- | --- |
| Hand-written infrastructure | 569 | 569 | 569 | 569 | 569 while old sites can upgrade |
| Added by hand | — | 18 | 18 | 69 | 129, plus baseline, downgrade check and start-up lock |
| Generated schema or types | — | 953 | 953 | 1,089 | 2,283, and hand-maintained afterwards |
| Removable after the last SQLite query is gone | — | 0 | 53 | 0 | 53, and parts of the adapters (83 of the added lines replace them) |
| The four prototype modules' queries | — | 105 | 120 | 131 | 131 |
| Places that differ by database, in the prototype | — | 0 | 1 with native PostgreSQL SQL | 1 new translation rule | 3 write paths, 2 list helpers, 2 schemas |
| New runtime packages | — | 0 | 1, with no dependencies of its own | 1 | 1, and 1 for development |
| Release status | — | — | 0.29, stable channel, before 1.0 | Release candidate | Release candidate |

The 53 lines need every query converted, including 191 that are put together from parts at run time; some of those in `core.js`, `backup.js` and `flow-v2-cards.js` even choose the table name that way. The `RETURNING` fix is the same size for all four and is not counted.

**Cost now and later (estimate):** D costs almost nothing now, and SQL mistakes keep showing up in tests instead of the editor. B costs little now, plus one package to keep up to date and two query styles for years. C costs the same as B, plus the schema corrections and the PostgreSQL traps. A costs a rewrite of 1,612 statements and a second migration system.

## 8. Phase 2 plan for D

Each step is one pull request into `integrate/backend-modernization`.

| Step | Content | Done when |
| --- | --- | --- |
| 2.1 | Add `generate-types.mjs`, `tables.ts` and the `--check` to `server:check`. The four TypeScript modules use the generated row types instead of their own | Changing `schema.sql` without regenerating fails CI |
| 2.2 | Make rebuilds safe: a test runs each new migration on related rows and fails if any disappear. The parked-rows recipe goes into `CONTRIBUTING.md` | The careless rebuild from this evaluation is stopped by the test |
| 2.3 | Close the restore lock gap: adapters return rows from `batch`; the lock and the workspace fence cover `RETURNING`; the nine calls use it | The slice 5 tests are in `scripts/`, fail before the change, and pass on SQLite and PostgreSQL. `worker-smoke` covers D1 |
| 2.4 | Move group 2 (`join`, `human-intros`, `force-stop`, `recovery`, 25 APIs) with the generated types. Write down every SQL mistake that review or tests catch | Same behavior on SQLite, D1 and PostgreSQL |
| 2.5 | Final comparison of D and B, and the conventions for new database code. **Owner decision** | See below |

**How 2.5 is decided:** by comparing D with B on the same modules, with compile-time SQL safety and developer experience weighted as in section 1. The evidence is the log from 2.4 (SQL mistakes and what caught them, readability, queries built from parts, type assertions, tests needed) and the same group 2 queries written in Kysely on the research branch. B uses the same generated types, adapters and migrations, so waiting until then costs nothing. The first version of this report would have stopped at D unless group 2 produced several mistakes; that bar no longer applies.

**Rollback:** no step changes the schema or the migration history, so each one can be reverted on its own.

**Reopen Drizzle** when 1.0 is final, rebuilds keep related rows and triggers, collations can be declared, and an older program refuses a newer database.

## 9. What was not tested

- Hosted Cloudflare: D1, Hyperdrive, latency and the deploy button. NOT RUN.
- Windows. The prototypes ran on macOS, and the slices on Linux with SQLite only.
- `push.ts`. The project templates stand in for the write slice.
- The end state of A or B with every query converted. Its cost is an estimate.
- Kysely's Migrator for new installations, rebuilds and data migrations. It had already failed the atomicity check.

## 10. Independent review

A reviewer from another model family got the goal, the claims and the files, and tried to disprove them. It confirmed the facts from the raw results and pointed out four things, all handled above:

| Point | Outcome |
| --- | --- |
| The effect of the restore lock gap was never measured | Correct. Testing it through the application lowered it from a serious problem to a small one (section 2) |
| "Passes every scenario" hid the careless rebuild | Correct. It now has its own row in section 6 |
| "At most 53 lines" ignored the adapters | Correct. Section 1 and section 7 now say so |
| The schema comparison relied on one tool | Checked again with `pg_dump`: identical |

It also suggested testing Drizzle with hand-written SQL migrations. That is alternative C.
