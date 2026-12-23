# Decision brief: how Aigile writes SQL and owns its schema

You are an independent reviewer. You do not know what the lead thinks, and you should say so if the evidence below looks slanted.

## The decision

Aigile (Node.js backend, TypeScript for new modules, about 1,700 SQL texts in about 55 files, most of it still JavaScript, written mostly by AI coding agents) now supports PostgreSQL only and Node only. SQLite, Cloudflare D1, Workers and the SQL translator are gone. Choose one:

1. **Native SQL**: `pg`, SQL text, row types generated from the real schema, some amount of SQL checking (see the curve below), the existing migration runner.
2. **Drizzle ORM + the existing migration runner**: Drizzle schema and queries for new code, raw SQL where clearer.
3. **Drizzle ORM + Drizzle Kit** with a verified migration transition.
4. **A staged plan or hybrid**, for example Drizzle Kit writes migration files and the existing runner executes them.

Judge five things separately: schema ownership, query execution, type generation, migration generation, migration execution.

## Priorities, set by the owner, in this order

1. Existing user data integrity and safe upgrades.
2. Correctness, security, and preservation of retained functionality.
3. Less handwritten infrastructure and long-term maintenance.
4. One engine, one dialect, one schema source of truth, one migration workflow.
5. Strong compile-time safety for people and AI coding agents.
6. Straightforward development, deployment, debugging and recovery.
7. Incremental modernization without unnecessary rewrites.

"The preferred outcome is the simplest sustainable architecture, not necessarily Drizzle." "Do not give a library credit for infrastructure removal unless the custom implementation can actually be retired." Existing raw SQL may stay for years next to whatever is chosen.

## Evidence (you can rerun all of it)

- `experiments/pg-only/README.md` and `experiments/pg-only/results/` in this worktree (`/Users/bread/orca/workspaces/aigile-oss-alansid/phase-2-research`). Commands are in the README. PostgreSQL 16, 17 and 18 run on 127.0.0.1:55416, 55417, 55418 (password `test`, database `aigile_test`); use your own schemas named `council_*` and drop them.
- Today's native code: `/Users/bread/orca/workspaces/aigile-oss-alansid/native-sql` (`src/schema.sql`, `src/migrations.js`, `src/db-pg.js`, `migrations/`), read-only.
- Earlier research, partly superseded: `docs/research/database-architecture-evaluation.md`, and `git show origin/integrate/backend-modernization:docs/research/kysely-comparison.md`.

Summary of the measurements:

| | Native SQL | Drizzle ORM + runner | Drizzle ORM + Kit | Hybrid (Kit writes, runner executes) |
| --- | --- | --- | --- | --- |
| Reproduces the production schema | yes | after corrections | after corrections | after corrections |
| Migration scenarios (baseline at 051, version jumps from 1.0.6, downgrade refusal, two processes at once, history kept) | all pass | same runner | fail without 84 lines of our own | all pass |
| Schema sources | 1 (`schema.sql`, 1,124 lines) | 2 | 1 (TypeScript, 1,298 lines) plus raw SQL for 3 triggers, 3 functions, a collation | same as Kit |
| Injected SQL mistakes caught before running, in new TypeScript code | 5% with types only; see the curve | 97% (compiler) | 97% | 97% |
| The same for the existing raw SQL | see the curve | none | none | none |
| Queries, results, latency | equal within noise | equal; 0.04 to 0.7 ms more | same | same |
| Our guards (restore lock, workspace fence) | covered | covered with about 30 lines; a Drizzle query returned without `await`, or a second `drizzle(pool)`, escapes them | same | same |
| Dependencies | none new | drizzle-orm 0.45.4 (1.0 is a release candidate since April) | plus drizzle-kit 0.31.11 (weak on renames without a terminal) | same as Kit |

SQL checker variants for native SQL (formatted lines of a development tool that asks PostgreSQL, nothing runs in production):

| | none | PREPARE every known text | + argument count and types | + result columns | full |
| --- | --- | --- | --- | --- | --- |
| Lines | 0 | 146 | 205 | 242 | 515 |
| Caught of 436 mistakes | 22 | 327 | 411 | 421 | 435 |
| Caught of 378 in modules it was not written for | 0 | 210 | 295 | 320 | 378 |
| Existing texts checked (of about 1,700) | – | 1,568 | 1,610 | 1,610 | 1,636 |
| Missed by this and by the contract tests, of 801 | 58 | 41 | 13 | 8 | 6 |

Kysely was compared earlier and is a reference point only. PgTyped and SafeQL were tried and each failed on part of the code (JavaScript files, SQL built from parts, or NULL checks); see `results/pgtyped.json` and `results/safeql.json`.

In the project's 169 past versions, only two groups of wrong SQL ever reached a commit, both SQLite-versus-PostgreSQL dialect mistakes.

## What a good answer contains

- A recommendation for each of the five parts, and one overall choice.
- The evidence that decides it. Check at least two claims above yourself instead of trusting them, and say which.
- The strongest argument against your own recommendation, and what would change your mind.
- What is missing or unfair in the evidence.
- If you recommend native SQL: which checker variant, and why it is worth owning. If you recommend Drizzle: how the existing raw SQL is protected, and who maintains what.
- Confidence from 0 to 1.

Under 900 words, plain English, in the file you are told to write. Do not change anything else.
