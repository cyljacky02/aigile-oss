# D or B: how new database code should be written (Phase 2.5)

**Status: superseded on 2026-12-23, kept as evidence.** The owner chose PostgreSQL as the only database, so the comparison is made again without SQLite and D1 ([decision](../agents/decisions.md)). The numbers below still hold for the setup they describe. Measured 2026-12-23 on the four modules moved in 2.4. Earlier work: [evaluation](database-architecture-evaluation.md), [log from 2.4](generated-types-log.md).

The code and raw results are at commit [`de73e85`](https://github.com/cyljacky02/aigile-oss/tree/de73e85b8436215b8d5df53f34a81167be97678b/experiments/db-architecture) (`de73e85b8436215b8d5df53f34a81167be97678b`) on `cyljacky02/refactor/backend-modernization-phase-2`. Do not delete that branch.

## 1. The options

| | What it is |
| --- | --- |
| **D** | SQL text plus row types generated from `schema.sql`. In use now |
| **D + checker** | D, plus a CI check that finds the SQL in `src/`, prepares it against `schema.sql` without running it, and compares it with its arguments and row type |
| **B** | Kysely writes the SQL text for new and moved TypeScript code; our adapters, restore lock and migrations stay. Existing SQL stays until its module moves |

The checker was not in the original plan. It came up while measuring D and B.

## 2. Recommendation

**D with the checker. Do not add Kysely now.** Confidence about 80%.

- **It catches the SQL bugs this project has really had.** Two sets of wrong SQL reached a commit in 169 versions. Both worked on SQLite and failed only on PostgreSQL. The checker finds both, because it also prepares the SQL on PostgreSQL. Kysely would not: here it writes SQLite text and never asks PostgreSQL.
- **D on its own is not good enough.** The compiler notices 3% of the SQL mistakes put into the code. Tests catch most of the rest, but only later.
- **The checker closes most of the gap to Kysely in new code, and also covers the code we already have.** In new TypeScript it catches 94% of the mistakes and Kysely 98%. It checks 1,588 of the 1,706 SQL texts in `src/` today, in JavaScript too, where Kysely covers none until a module is rewritten.
- **One way to write SQL.** With Kysely, two styles would live side by side for as long as the remaining 410 APIs take to move.

**Choose Kysely instead if** autocomplete and errors while typing matter most, or if you do not want to own a checker. It is the stronger tool inside the code it covers.

## 3. Measured

### SQL mistakes noticed before any test runs

One mistake at a time was put into both versions of the four modules.

| Mistake | D today | D + checker | Kysely |
| --- | --- | --- | --- |
| Misspelled table | 0 of 75 | 74 of 75 | 68 of 68 |
| Misspelled column | 5 of 340 | 326 of 340 | 303 of 310 |
| Value of the wrong type | 7 of 134 | 111 of 134 | 149 of 149 |
| `NULL` into a `NOT NULL` column | 4 of 39 | 39 of 39 | 41 of 41 |
| Required column left out of an `INSERT` | 3 of 26 | 26 of 26 | 26 of 26 |
| Column missing from `SELECT` | 0 of 27 | 27 of 27 | 22 of 29 |
| **Together** | **19 of 641 (3%)** | **603 of 641 (94%)** | **609 of 623 (98%)** |
| Two values swapped | 2 of 81 | 8 of 81 | 6 of 55 |
| Argument missing (cannot happen in Kysely) | 6 of 87 | 73 of 87 | — |

The contract tests catch 81% to 100% of each kind in the table's first block, in both versions. With the checker, 11 wrong value types were noticed by nothing at all; with Kysely, none.

### SQL mistakes in the project's own history

The checker ran on every past version of `src/`, with that version's own schema.

| | Versions | Real mistakes found |
| --- | --- | --- |
| SQLite | 169 | None, except the `NULL` row types written in 2.4 and fixed in review |
| PostgreSQL | 147, since support was added (one could not be checked) | `reviews.js` used `json_extract` in a way PostgreSQL rejects, for 19 commits over about a day. Three statements used `instr` or `json_valid` in the commit that introduced PostgreSQL |

None of them was released. This only shows mistakes that reached a commit; mistakes fixed while writing leave no trace. It also says how rare they are: the test suite already stops most of them, so either option mainly saves time while writing.

### The rest

| | D + checker | Kysely |
| --- | --- | --- |
| Covers existing SQL | 1,588 of 1,706 texts, about 1 second | Only what is rewritten |
| Checks PostgreSQL | Yes: 1,239 of 1,241 texts prepare on PostgreSQL 16; the other two are SQLite-only branches | No, it only knows SQLite text |
| Feedback | `npm run server:check` and CI | While typing |
| Row types | Written next to the SQL, checked against it | Worked out from the query |
| Queries built from parts | Text and arguments kept in step by hand. Not checked when a part is only known at run time (118 texts, 5 of them in the four modules) | Safer. One `as unknown as` was needed to share a condition between two queries |
| Behavior of the four modules | Merged version | Same 277 responses on SQLite, PostgreSQL 16 and D1 (local workerd), and the same results for about 10,700 random requests on SQLite |
| Lines, same format | 1,928 | 2,305, plus 30 shared |
| New package | None | 1, no dependencies of its own, before 1.0 (0.29) |
| Worker size, minified and gzip | No change | +35 KiB |
| We maintain | 173 lines of checker, which reads SQL with simple rules. This is the main cost: nobody else maintains it | 30 lines of setup |
| Also needs changing | An exception for one fragment in `card-releases.js` | `touchesAccess()` in `access-grants.js`: it does not recognise Kysely's quoted table names, so the permission comparison silently misses those writes |

### Queries written by agents

Eight agents, two model sizes, each wrote the same eight new queries without running anything, four per style. All eight files compiled. **No difference between the styles.** One D answer returned a list where the task wanted the stored text. Two answers in each style wrote two audit rows when two renames ran at the same moment on PostgreSQL. Neither the checker nor Kysely sees that kind of mistake; only a test with two requests at once does. Eight answers are too few to rank the styles.

## 4. Independent opinions

Two other models got the same neutral description and could run everything. They **disagreed**:

- **GPT-6.2:** Kysely for new TypeScript code, checker as an extra (0.8).
- **Claude Opus 5.5:** D with the checker, once it also checks required `INSERT` columns and `LEFT JOIN` (0.65).

Both showed that the first version of this test was unfair to Kysely: it left out wrong value types, `LEFT JOIN` and required columns, and it scored a tie. The table above is the corrected test. The checker was extended with exactly those checks; it now notices every mistake that the GPT report said only Kysely catches.

A third run, by GPT-6.2, tried to disprove the claims. It showed that my Kysely copy lacked one fix from the merged version, so that part was redone. It also pointed out that preparing a statement proves neither correct logic nor correct permissions, and suggested replaying the history, which gave the strongest evidence here.

## 5. Conventions if you choose D with the checker

1. Write SQL as text from constants, `?:` and fixed lists, so the checker can follow it. A fragment passed as a parameter gets a literal type, such as `"id = ?" | "clear_id = ?"`.
2. SQL the checker cannot follow needs a comment that says why, and a test that runs every variant.
3. Row types come from `Row<…>` and `Joined<…>`. Write by hand only aggregates and aliases; `MAX`, `MIN` and `SUM` can be `NULL`.
4. A list is one parameter: `IN (SELECT value FROM json_each(?))`.
5. Read back a write with `RETURNING`; use `db.batch` for writes that belong together.
6. A write that depends on a check, and its audit row, stand or fall together. Test it with two requests at once.
7. `server:check` fails on any problem. The PostgreSQL job in CI also prepares every text on PostgreSQL.

With Kysely, rules 4 to 6 stay the same; new and moved TypeScript queries use Kysely, SQL text needs a reason, `.execute()` is never called, and the checker is still worth adding for the old code.

**Either way it can be changed later:** both use the same generated types and adapters, and neither changes the schema.

**Reopen the decision when** more than 10% of new queries cannot be checked, the checker needs exceptions regularly, or a mistake that Kysely would have caught reaches production.

## 6. Not tested

- Hosted Cloudflare D1 and Hyperdrive: NOT RUN.
- The checker on kinds of SQL the project does not use yet, beyond a few examples with `WITH`, `UNION`, window functions and upserts.
- SQL inside `db.kind === 'postgres'` branches: the checker skips it today. Checking it only on PostgreSQL would be a small addition.
- Long-term productivity of either style.
