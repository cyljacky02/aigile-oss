# PostgreSQL-only evaluation: native SQL, Drizzle ORM, or Drizzle ORM + Kit

Evidence for the decision on how Aigile writes SQL and owns its schema once PostgreSQL is its only database. Measured 2026-12-23. Nothing in the product imports this folder; `src/`, `scripts/` and `migrations/` are not changed.

| Key | Option |
| --- | --- |
| A | Native SQL with `$1`, row types from the PostgreSQL catalog, `mistakes/check-pg.mjs`, the existing runner without the translator |
| B | Drizzle ORM queries, `schema.sql` and the existing runner stay |
| C | Drizzle schema in TypeScript, Drizzle Kit migrations, the official migrator. `C+own` adds the lock, baseline and downgrade check we would have to write (`migrations/drizzle-safe.mjs`) |
| hybrid | Drizzle Kit writes the SQL file, the existing runner executes it |

`stable` is drizzle-orm 0.45.4 with drizzle-kit 0.31.11 (npm `latest`), `rc` is 1.0.0-rc.6 in `rc/`.

## Run it

Node 24 or later, Docker, Python 3 (it answers one Drizzle Kit question in a pseudo terminal), `npm ci` in the repository root, here, in `rc/`, `safeql/` and `../db-architecture/`. PostgreSQL 16, 17 and 18 on 127.0.0.1:55416, 55417 and 55418, in containers named `aigile-eval-pg16` and so on, password `test`, database `aigile_test`. Everything happens in schemas named `evalpg_*`, which each script drops. `EVAL_PG=pg17` limits the servers, `EVAL_DRIZZLE=stable` the Drizzle version.

| Experiment | Command | Results |
| --- | --- | --- |
| Native files used by all options (already generated) | `node native/build.mjs && node migrations/freeze.mjs` | `native/` |
| 1. Schema fidelity | `node drizzle/build-schema.mjs && node drizzle/fidelity.mjs && node drizzle/pull-check.mjs` | `drizzle-schema.json`, `fidelity.json`, `pull-check.json` |
| 2. Same behavior as production | `node queries/compare.mjs 3000 [seed]`, with `EVAL_B=rc` for 1.0-rc.6 | `queries-compare*.json` |
| 2. Latency and plans | `node queries/latency.mjs` | `queries-latency.json` |
| 2. The product's own tests with the ported modules (needs `npm run web:build` in the root) | `node queries/product/suite.mjs` | `product-suite.json` |
| 3. Guards | `node --import ./queries/product/register.mjs guards/run.mjs` | `guards.json`, `guards.txt` |
| 4. Migrations | `node migrations/run.mjs && node migrations/rename-default.mjs` | `migrations.json`, `migrations.txt`, `rename-default.json` |
| 5. Mistakes | `node mistakes/mutations.mjs && node mistakes/silent.mjs` | `mistakes.json`, `silent.json` |
| 5. The checker on the ported modules, on today's `src/` | `node mistakes/check-pg.mjs --list`, `node mistakes/check-pg.mjs --legacy --list` | `checker-ported.json`, `checker-src.json` |
| 7. How small can the checker be: A0 to A4 | `git -C ../.. archive 90f7351 src migrations package.json scripts \| tar -x -C .tmp/native && node mistakes/curve.mjs` (12 minutes) | `curve.json` |
| 7. SQL that no test runs | `mistakes/unexecuted.mjs` (two steps, described in the file) | `unexecuted.json` |
| 7. Forgetting `schema.sql` or the migration | `node migrations/forgotten.mjs` | `forgotten.json` |
| 5. PgTyped, SafeQL | `node mistakes/pgtyped.mjs`, `node mistakes/safeql.mjs` | `pgtyped.json`, `safeql.json` |
| 5. Types from the PostgreSQL catalog | `node lib/generate-types.mjs` | `types.json` |
| 6. What is left | `node measure.mjs` | `infrastructure.json` |

A `FAIL` is a finding about an option, not a broken script.

## The same query in A and B

Audit log, optional filters (`queries/a/audit-log.ts`, `queries/b/audit-log.ts`):

```ts
// A: one fixed text, so the checker sees all of it. PostgreSQL drops the unused conditions when it plans.
db.all<AuditRow>(
  `SELECT seq, action, actor_id, project, target_id, at, detail FROM audit_log
  WHERE workspace_id = $1 AND (project IS NULL OR project = ANY($2))
    AND ($3::text IS NULL OR project = $3) AND ($4::text IS NULL OR action = $4) …
  ORDER BY seq DESC LIMIT $9`, workspace, allowed, project, action, …, limit + 1);

// B
orm.select(columnsOf(audit_log)).from(audit_log).where(and(
    eq(audit_log.workspace_id, workspace),
    or(isNull(audit_log.project), inArray(audit_log.project, allowed)),
    project ? eq(audit_log.project, project) : undefined,
    action ? eq(audit_log.action, action) : undefined, …
  )).orderBy(desc(audit_log.seq)).limit(limit + 1);
```

Counter with `RETURNING` (`login-attempts.ts`). The part that matters is raw SQL in both:

```ts
// A
`INSERT INTO login_fails (username, count, last_at, locked_until) VALUES ($1, 1, $2, 0)
 ON CONFLICT (username) DO UPDATE SET
   count = CASE WHEN login_fails.locked_until = 0 AND login_fails.last_at >= $3 THEN login_fails.count + 1 ELSE 1 END, …
 RETURNING count, locked_until`

// B
orm.insert(login_fails).values({ username, count: 1, last_at: now, locked_until: 0 })
  .onConflictDoUpdate({ target: name, set: {
    count: sql`case when ${locked_until} = 0 and ${last_at} >= ${now - lockMs} then ${count} + 1 else 1 end`, … } })
  .returning({ count, locked_until });
```

A condition shared by two statements (`recovery.ts`). In A each fragment numbers its own values through `$`; in B it is a value:

```ts
// A
const target: Condition = ($) => `id = ${$(row.id)} AND deleted_at = ${$(row.deleted_at)} AND purge_at > ${$(at)} AND purged_at IS NULL`;
// B
const target = and(eq(messages.id, row.id), eq(messages.deleted_at, row.deleted_at!), gt(messages.purge_at, at), isNull(messages.purged_at));
```

## The checker in four sizes

`mistakes/variants/a1.mjs`, `a2.mjs` and `a3.mjs` are complete commands: `AIGILE_TEST_PG_URL=… node mistakes/variants/a1.mjs <checkout> [--list]`. They read the native SQL branch (commit `90f7351`, SQL with `?`). A4 is `check-pg.mjs`.

- A1 to A3 were written to be short and laid out by prettier. A4 was not written for size, so part of its 515 lines is style and support for the `$(value)` helper of the ported modules; for A1 to A3 that helper's rules are in `curve.mjs` and not counted.
- The contract-test results are the existing ones from `../db-architecture/results/mutations.json`. Those tests ran on SQLite.
- The mistakes do not include a row type that wrongly says "never NULL" (LEFT JOIN, `MAX` without rows). Only A4 looks for that.
- In `forgotten.json` the one FAIL is harmless: the runner executes `schema.sql` after an upgrade, so a forgotten index is created anyway.

## Where the setup favors one option

- **Towards A:** the modules were SQL text before, so A is close to a copy and B is a rewrite. The checker was written, and twice corrected, while looking at these four modules; the column "unseen" in `mistakes.json` uses three modules it was never adjusted to. The files count the checker in long lines (102); laid out by prettier it is 515.
- **Towards B and C:** the Drizzle schema is generated and corrected by a script here. By hand it would be more work. The B modules use `satisfies` where a shared object goes into `.set()`; without it a misspelled column is dropped silently (`mistakes/silent.mjs`).
- The experiment may only use schemas, not databases. `drizzle-kit pull` therefore ran on a schema other than `public`, and its output was renamed. `pull-check.mjs` shows that the faults found in 0.31.11 are not caused by that.
- Latency was measured with PostgreSQL in Docker on a Mac that other test runs also used. Compare the columns with each other, not with production.
- `queries/compare.mjs` gives the audit rows of one purge the same order in all three databases. The production `INSERT … SELECT` has no `ORDER BY`, so PostgreSQL may number them differently each time; `CONTROL=1` runs production three times and shows whether a difference comes from that.

## Not tested

The end state with all of about 1,700 statements converted, `drizzle-kit push`, Drizzle's relational queries (`db.query`), managed PostgreSQL services and poolers such as PgBouncer, PostgreSQL below 16, Windows, and running the checker without a PostgreSQL server (PGlite).
