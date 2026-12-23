# Database architecture evaluation (Phase 2.0)

Isolated prototypes that compare Drizzle, Kysely and the existing database code. Nothing in the product imports this folder, and nothing here touches a real database. The conclusions are in [docs/research/database-architecture-evaluation.md](../../docs/research/database-architecture-evaluation.md).

| Key | Alternative | Code |
| --- | --- | --- |
| A | Drizzle ORM + Drizzle Kit: official drivers, one schema for SQLite/D1 and one for PostgreSQL | `a-drizzle/` |
| B | Kysely writes the SQL, the existing adapters run it, existing migrations | `b-kysely/` |
| B2 | The same as B, but Kysely writes PostgreSQL itself, so those queries skip `sql-pg.js` | `b-kysely/` |
| C | Drizzle ORM with the SQLite schema only, existing adapters and migrations | `c-drizzle-one-schema/` |
| D | The existing SQL with row types generated from `schema.sql` (control) | `d-control/` |

## Phase 2.5: D against B on real modules

Added after Phase 2.4 was merged into this branch. The Phase 2.0 results above were made at commit `dd3415c`; check that commit out to reproduce them, because the production modules they swap have changed since.

| Command | What it answers |
| --- | --- |
| `node --import ./experiments/db-architecture/group2/register.mjs scripts/<name>-contract-test.js` (repository root) | The four group 2 modules with every query in Kysely (`group2/`) pass the product's contract tests. `CONTRACT_LOG=file` writes every request and response |
| `node fuzz/run.mjs <old checkout> <new checkout> [seed] [requests]` | The same random requests against two versions: every response and 11 tables compared |
| `node sql-check/check-sql.mjs --list [--pg <url>]` | Prepares every SQL text in `src/`, JavaScript included, against `schema.sql`, compares it with its arguments and row type, and optionally prepares it on PostgreSQL |
| `node sql-check/history.mjs`, `sh sql-check/history-pg.sh <url>` | The checker on every past version of `src/`, on SQLite and on PostgreSQL |
| `node types/mutations.mjs` | About 1,500 injected SQL mistakes in both versions: which are caught by the compiler, the SQL checker and the contract tests (5 minutes) |
| `council/` | The neutral brief, the two independent reports, the author's first answer, and the attempt to disprove the claims |
| `node agents/grade.mjs` | Eight queries that eight agents wrote without running anything, four in each style (`agents/out/`), graded by tests written before the answers were read |

## Run it

Needs Node 24 or later, Docker, and `npm ci` in the repository root and in this folder. Versions are pinned in `package.json` and `package-lock.json`.

```bash
docker run -d --rm --name aigile-eval-pg16 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=aigile_test -p 127.0.0.1:55416:5432 --shm-size=256m postgres:16-alpine
docker run -d --rm --name aigile-eval-pg17 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=aigile_test -p 127.0.0.1:55417:5432 --shm-size=256m postgres:17-alpine
```

| Command | What it answers |
| --- | --- |
| `node schema/drizzle-limits.mjs` | What `drizzle-kit pull` keeps and loses from the real schema |
| `node a-drizzle/build-schema.mjs` | Writes both Drizzle schemas: pull plus the corrections it needs |
| `node migrations/drizzle-kit.mjs` | The migration scenarios with Drizzle Kit (A) |
| `node migrations/existing-runner.mjs` | The same scenarios with the production runner (B, C, D) |
| `node migrations/kysely-migrator.mjs` | Kysely's own Migrator, judged separately |
| `node tests/contract.mjs` | The five slices: same reads, same writes, atomicity, restore lock |
| `node tests/lock-impact.mjs` | How much the `RETURNING` gap in the restore lock matters in the real application |
| `node schema/pg-dump-check.mjs` | A second schema comparison, with `pg_dump` |
| `node tests/product-suite.mjs` | The product's own tests with each alternative swapped in (run `npm run web:build` in the root first; about 10 minutes) |
| `node drivers/node-sqlite.mjs` | What each library needs from `node:sqlite`; run it in `node:22.13.0-alpine` too |
| `node drivers/workers.mjs` | Bundle size, and the real Worker in local workerd on D1 and Hyperdrive |
| `node types/negative.mjs` | Which mistakes the compiler catches |
| `node measure/performance.mjs` | Statements, D1 rows read and written, query plans, latency |
| `node measure/compile-cost.mjs` | CPU time to build one query |
| `node measure/infrastructure.mjs` | Lines of code now, added and generated |
| `node measure/count-sql.mjs` | SQL statements in `src/`, tables, indexes, triggers |
| `node migrations/released-image.mjs` | Whether the released 2.1.0 image refuses a database upgraded by the existing runner, and by Drizzle |
| `node migrations/d1-script.mjs` | The real `scripts/migrate.js --local` through the wrangler command line |

`EVAL_PLATFORMS=sqlite,d1,pg16,pg17` limits the databases. Results are written to `results/`. A `FAIL` in the output is a finding about an alternative, not a broken script; the report explains each one.

## How the product suite uses an alternative

`swap/register.mjs` is a Node loader hook. It reads `audit-log.ts`, `card-timing.ts`, `project-templates.ts` and `flow-deliveries.js`, replaces their SQL calls with calls to the chosen prototype, and leaves sign-in, permissions, validation and responses as they are. Each replacement must match exactly once, so the hook stops with an error when the production code changes. `src/` itself is not modified.
