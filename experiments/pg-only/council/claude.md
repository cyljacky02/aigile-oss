# Council answer (Claude): how Aigile writes SQL and owns its schema

## Recommendation

**Overall: option 1, native SQL, with checker variant A3.** Confidence 0.75.

- **Schema ownership:** `schema.sql` plus frozen, forward-only `migrations/`. Run the "fresh install = upgraded site" catalog comparison on every PR.
- **Query execution:** `pg` through the existing `get/all/run/batch` adapter.
- **Type generation:** generate row types from the PostgreSQL catalog. CI fails if the output differs from the committed file.
- **Migration generation:** write the SQL by hand.
- **Migration execution:** keep the existing 73-line runner.

## What decides it

1. **Drizzle retires none of our own code.** `infrastructure.json` marks every custom piece "retained" under every option. The 1,700 raw texts stay and need checking under every option, so the checker is a cost of the codebase, not of option 1. Drizzle adds on top: a second 1,298-line schema, or Kit with a wrapper and snapshots.
2. **The Drizzle migrator is weaker on priority 1.** I read `migrate()` in drizzle-orm 0.45.4 (`pg-core/dialect.js`):
   - it takes no advisory lock;
   - it compares only the newest `created_at`, so a migration from a late-merged branch is skipped without an error;
   - it never refuses a newer database.

   Our runner covers all three, in one transaction under `pg_advisory_xact_lock`.
3. **Kit puts data at risk when nobody is at a terminal**, which is how agents run. A rename becomes ADD plus DROP COLUMN (`rename-default.json`). A generated NOT NULL change fails on tables that already have rows.
4. **Drizzle weakens the guards.** A Drizzle query that is not awaited escapes the restore lock. In pool mode, mixing raw and ORM calls in one transaction uses two connections or hangs the pool (`guards.txt`). A misspelled `.set()` key is dropped silently (`silent.json`). Each fix is more code of our own.

## Claims I checked myself

- **Drizzle migrator:** confirmed from its source (point 2).
- **The checker curve:** I ran A1 and A2 on a copy of native-sql `90f7351` on PG17, then dropped the schema and the copy.
  - The baseline matches `curve.json`: 1732 texts, 122 not checked, 1 false alarm, about 6 seconds.
  - I injected six mistakes of my own:
    - `IFNULL`: caught by A1 and A2.
    - `INSERT OR REPLACE` in `cards.js:106`: caught by both. That line has `.catch(() => {})`, so at run time it would fail silently forever.
    - A missing value: caught by A2 only.
    - Two swapped values: missed. `nowIso` is an untyped injected parameter, which is `any` in JS.
    - A reversed comparison: missed, as expected.
    - `COLLATE NOCASE`: correctly not reported, because the schema defines `nocase`.
  - So PREPARE catches the SQLite-versus-PostgreSQL mistakes, the only kind ever committed. The type checks are weaker in JS than the curve suggests.

## Why A3

- **A2** costs 59 lines more than A1 and cuts the mistakes that both the checker and the tests miss from 41 to 13.
- **A3** costs 37 more lines. It checks the row type in `db.get<Row>()`, so it grows in value as new code moves to TypeScript. It also catches the silent `undefined` from a column missing in a SELECT.
- **A4** costs 273 more lines to go from 8 misses to 6, mostly by inferring NULLs. A NOT NULL violation fails loudly, so this is not worth owning yet.
- **Ownership:** the backend team owns the checker and runs it in CI against the test PostgreSQL, with rules kept as small as lint rules.

## The strongest argument against

A3 is about 240 lines of our own analysis on the TypeScript compiler API. It runs in CI, not in the editor, and skips 7% of texts. TypeScript 7 (the Go port) may change that API. Drizzle gives agents editor-time errors for free, in a library they already know. If most data access were moving to TypeScript anyway, 97% compiler coverage with no tool of our own would be attractive.

**What would change my mind:**
- the checker breaking or raising false alarms often, or TypeScript 7 forcing a rewrite;
- a commitment to convert most queries to TypeScript within a year;
- Drizzle 1.0 shipping a locked, set-based migrator that refuses downgrades, plus safe non-interactive renames. Even then I would use Drizzle ORM only for new TypeScript code, with our runner (option 2 or the hybrid).

## Missing or unfair in the evidence

- **Wrong-type mistakes are too easy.** They are injected as the literal `42`, which any type checker sees. Realistic swaps are caught about 20% of the time by both A and B, so both "97%" and 411 of 436 overstate protection for JS-heavy code.
- **Drizzle's 97% is TypeScript only.** Most of the code is JS.
- **The contract tests ran on SQLite.**
- **"One schema source" for native is generous.** `schema.sql` and the migrations are kept equal only by `release-upgrade-check.mjs`, which CI runs separately. Kit also needs raw SQL for the triggers, functions and collation.
- **Not tested:** PgBouncer, managed PostgreSQL, the fully converted end state, and how often agents actually make each kind of mistake.
- **Not verified by me:** "only two groups of wrong SQL ever reached a commit."
- **The setup is slanted towards A, as the README admits.** The ported modules were copies of the SQL, and the checker was tuned on them. The "unseen" column reduces this but does not remove it.
