# Generated types in practice: moving 25 APIs (Phase 2.4)

Evidence for the 2.5 decision between D (the SQL we have, with generated row types) and B (Kysely as a compile-only query builder). Written while `join`, `human-intros`, `force-stop` and `recovery` moved to TypeScript, 2026-12-23. One AI agent did the work, porting SQL that already ran in production, so expect fewer SQL mistakes here than in new features.

## Numbers

| | `join` | `human-intros` | `force-stop` | `recovery` | Total |
| --- | --- | --- | --- | --- | --- |
| APIs | 8 | 6 | 3 | 8 | 25 |
| SQL statements | 11 | 16 | 8 | 22 | 57 |
| Built from parts at run time | 0 | 5 | 0 | 14 | 19 |
| Reads that name their row type | 6 | 7 | 4 | 7 | 24 |
| … of which the type is written by hand (alias, `COUNT`, `MIN`, `COALESCE`) | 1 | 0 | 1 | 3 | 5 |
| `as` casts | 0 | 0 | 0 | 0 | 0 |
| `JSON.parse` results used as a typed value without a check | 1 | 1 | 1 | 0 | 3 |
| Lines before → after (Prettier format) | 173 → 510 | 152 → 488 | 105 → 281 | 255 → 649 | 685 → 1,928 |
| Contract test lines | 134 | 137 | 118 | 165 | 554, plus 69 shared |

## Mistakes and what caught them

| Mistake | Kind | Compiler (D) | Review | Contract test | Random comparison | Would Kysely catch it? |
| --- | --- | --- | --- | --- | --- | --- |
| `human-intros`: `responsibility: null` treated as "not sent" | Logic | Missed | **Caught** | Missed, case added | — | No |
| `human-intros`: `canEdit: false` returned where the old API leaves the field out | Logic | Missed | Missed | Missed, case added | **Caught** | No |
| `human-intros`: the leader lookup moved ahead of the membership check, so `__proto__` as a project gave 500 instead of 403 | Logic | Missed | **Caught** by a second agent | Missed, case added | Missed | No |
| `recovery`: row types written by hand said `project`, `clear_id` and `purge_at` cannot be `NULL` | Type | Missed | **Caught** | — | — | Yes, and the SQL checker prototype too |
| Contract test: two `INSERT`s with column names that do not exist (`by_id`) | SQL | Not checked, tests are JavaScript | **Caught** while reading `schema.sql` | — | — | Yes, in TypeScript |

**No SQL mistake was made in the four modules.** Nothing failed only on PostgreSQL or D1.

## What the types did and did not do

- **They pushed `NULL` handling into view.** For example, `purge_at` in `canRestore` had to be checked before the code compiled. This works only where the row type comes from the schema.
- **They replaced guesses.** Rows of a single table are no longer declared by hand, and people (`Person`, `Viewer`) now carry every column of `participants`.
- **Every read is a promise nobody checks.** `db.get<Row<"messages", "id">>("SELECT …")` compiles whatever the SQL selects. That is 24 places in four modules where the type and the SQL can drift apart. The 5 with hand-written parts have no link to the schema for those columns. The first version of `recovery` had 6, and two of them claimed that `project`, `clear_id` and `purge_at` cannot be `NULL`. The compiler accepted it; Kysely, the SQL checker prototype and a reviewer all noticed.
- **Writes have no types.** 31 of the 57 statements are `INSERT`, `UPDATE` or `DELETE`. Column names, the number of `?` and the order of the arguments are checked only when a test runs them.

## Queries built from parts

All 19 are small: a shared condition used in a check and in the write that follows (`recovery`), a shared `ON CONFLICT` clause (`human-intros`), and one optional filter. Two things were uncomfortable:

- The arguments have to be kept in step with the `?` by hand. In `purgeMessages` the same clause appears once in one statement and inside `EXISTS` in another, with other arguments before and after it.
- `assertEvent` takes a condition as text and puts it into a `CASE WHEN`. Its callers are all over `core.js`. No library makes this pattern disappear; Kysely can type it only if every caller moves too.

There was no query with many optional filters. The closest is the audit log from group 1 (7 filters), which reads well as an array of clauses.

## Testing that was needed

- 277 requests in four contract tests, run on the old code first, then on the new code: identical on SQLite, PostgreSQL 16 and D1 (local workerd).
- About 64,000 random requests on SQLite, 5,400 on PostgreSQL 16 and 4,000 on D1, the same against old and new code, comparing every response and 11 tables afterwards (`fuzz/` in `experiments/db-architecture` on the research branch). It found the `canEdit` difference that the contract tests had missed. The only remaining difference is the order in which two messages with the same deadline are purged, which is random in the old code too.
- With D, a contract test has to run every statement at least once, or a wrong column name stays hidden. These four tests miss three statements: the platform default for recovery days, and the administrator checks for the platform and for a second workspace. `project-governance-test` covers those.

Hosted D1 and Hyperdrive: NOT RUN.
