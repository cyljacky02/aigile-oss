# Postgres poolers, managed Postgres, Drizzle and TypeScript 7: primary-source findings

Checked 2026-12-24. Sources: official docs, release notes, project repos/issues, npm registry, and published npm packages.
Labels: **[doc]** = documented; **[source]** = read in published package or repo; **[tested]** = run locally in PGlite (throwaway script, not the real app or a real server); **[inference]** = my conclusion; **UNVERIFIED** = no primary confirmation found.

## 1. PgBouncer

Current version: **1.26.2, 2026-12-15** (ten CVE fixes, including CVE-2026-145683, a cross-user SQL execution bug in transaction/statement mode). https://www.pgbouncer.org/changelog.html

| Feature | Session pooling | Transaction pooling |
|---|---|---|
| Session advisory locks | Yes | **Never** |
| `pg_advisory_xact_lock` | Yes | Works, because the server stays assigned for the whole transaction [inference; the table lists only session-level locks] |
| `SET` / `RESET` | Yes | **Never** (`SET LOCAL` in a transaction is fine) |
| `LISTEN` | Yes | **Never** (`NOTIFY`: yes) |
| Protocol-level named prepared statements | Yes | Yes, if `max_prepared_statements` > 0 |
| SQL `PREPARE` / `DEALLOCATE` | Yes | Never |
| Startup parameters | Yes | Yes, tracked ones only |

Source: https://www.pgbouncer.org/features.html

**Prepared statements**
- Added in **1.21.0** (2023-10-16), off by default: "you need to change the new `max_prepared_statements` setting to a non-zero value". https://www.pgbouncer.org/changelog.html
- On by default since **1.24.0** (2025-01-10): "`max_prepared_statements` is now set to **200** by default". Same page.
- It tracks "protocol-level **named** prepared statements". https://www.pgbouncer.org/config.html#max_prepared_statements

**Startup parameters and `options`** (matters for `DATABASE_SCHEMA`)
- Default rule: "PgBouncer allows only parameters it can keep track of in startup packets ... All other parameters will raise an error." https://www.pgbouncer.org/config.html#ignore_startup_parameters
- `options` is parsed since **1.20.0**, but "only works for PostgreSQL parameters that PgBouncer tracks". 1.20.1 fixed ignoring unknown parameters inside `options`. https://www.pgbouncer.org/changelog.html
- `ignore_startup_parameters = options` makes unknown parameters inside `options` ignored. For `search_path` on versions before 1.26 this means the app silently runs with the default schema [inference]. https://www.pgbouncer.org/config.html#ignore_startup_parameters
- `track_extra_parameters` accepts parameters contained in `options`, not `options` itself. https://www.pgbouncer.org/config.html#track_extra_parameters

| PgBouncer | Result of `options=-c search_path=x` |
|---|---|
| up to 1.25.x, default config | `FATAL: unsupported startup parameter` (explicit) |
| 1.26.0+, PG 18 | Accepted and tracked (PG 18 reports `search_path`) |
| 1.26.0+, PG 16/17 | Accepted, but **can silently be wrong** |

- Issue #1635 (open): "turns an explicit startup error into a silently wrong `search_path`". https://github.com/pgbouncer/pgbouncer/issues/1635
- #1634: in transaction mode, clients can get each other's value on PG 17 and older. The fix (PR #1637) merged to master on 2026-10-07, but its commit is **not in 1.26.2** [source: tag comparison]. https://github.com/pgbouncer/pgbouncer/issues/1634
- #1633 (open): in **session** mode the value is lost after `server_reset_query`. https://github.com/pgbouncer/pgbouncer/issues/1633
- Maintainer workarounds: `SET LOCAL search_path` per transaction, or `ALTER ROLE/DATABASE ... SET search_path`. https://github.com/pgbouncer/pgbouncer/issues/1635

## 2. AWS RDS / Aurora PostgreSQL

**Versions**
- RDS: 16, 17 and 18 all in standard support (latest 16.16, 17.12, 18.7). Standard support ends 2029-02-28, 2030-02-28, 2031-02-28. https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html
- Aurora: 16.1+, 17.4+, 18.3+ (18 released on Aurora 2026-06-11). https://docs.aws.amazon.com/AmazonRDS/latest/AuroraPostgreSQLReleaseNotes/aurorapostgresql-release-calendar.html
- RDS Proxy with RDS: PG 10 to 18, "All available versions" (checked for N. Virginia and Frankfurt). https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.RDS_Fea_Regions_DB-eng.Feature.RDSProxy.html
- RDS Proxy with Aurora: 16.1+, 17.4+, 18.3+ (same regions). https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.Aurora_Fea_Regions_DB-eng.Feature.RDS_Proxy.html

**Pinning on PostgreSQL** (https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-pinning.html)

| Action | Pins? |
|---|---|
| `SET`, `set_config` (even `set_config(..., true)`) | Yes |
| `SET LOCAL` inside an explicit transaction | No |
| `pg_advisory_lock`, `pg_try_advisory_lock` | Yes |
| `pg_advisory_xact_lock`, `_shared` and try variants | **No** (explicitly exempted) |
| SQL `PREPARE` / `EXECUTE` / `DEALLOCATE` / `DISCARD` | Yes |
| `LISTEN`, temp tables, cursors, `nextval` / `setval` | Yes |
| Any statement over 16 KB | Yes (all engines) |

- Extended query protocol no longer pins since Nov 2023: the proxy "will continue to pool and share database connections when it detects an extended query protocol message". https://aws.amazon.com/about-aws/whats-new/2023/11/amazon-rds-proxy-postgresql-extended-query-protocol
- Behaviour of *named* protocol-level statements specifically: UNVERIFIED.
- Pinning filters are not available: "RDS Proxy doesn't support session pinning filters for PostgreSQL." https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html
- Startup parameters recognised: `user`, `database`, `application_name`, `client_encoding`, `DateStyle`, `TimeZone`, `extra_float_digits`, **`search_path`**. `options` is **not** listed. https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-connecting.html
- Documented error: "RDS Proxy currently doesn't support the option {option_name}". Whether `options=-c search_path=` triggers it: UNVERIFIED, but likely. https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.troubleshooting.html
- Idle client connections close after 30 minutes by default. An idle lock-holding connection would lose its lock [inference]. https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-creating.html

ICU/collation: nothing found that affects the A/B choice.

## 3. Neon

- Versions: "14, 15, 16, 17, 18, and 19. Postgres 18 is the default." https://neon.com/docs/reference/compatibility
- Pooled (`-pooler` host) = PgBouncer, `pool_mode=transaction`, `max_prepared_statements=1000`; users cannot change the settings. https://neon.com/docs/connect/connection-pooling
- Not supported when pooled: `SET`/`RESET`, `LISTEN`/`NOTIFY`, SQL `PREPARE`, session-level advisory locks. Protocol-level prepared statements work. Same page.
- Migrations: use a **direct** connection for "Schema migrations", "Session-level advisory locks" and `CREATE INDEX CONCURRENTLY`. Same page. Drizzle Kit is named explicitly: https://neon.com/docs/connect/choose-connection
- `options` on the pooler: fails with "unsupported startup parameter in options: <...>". `search_path` is not in Neon's allowed list. https://neon.com/docs/connect/connection-errors#unsupported-startup-parameter
- Scale to zero: suspends after 5 minutes with "no active queries"; paid plans can disable it, Free cannot. https://neon.com/docs/introduction/compute-lifecycle
- On suspend, session context is lost, naming "advisory locks" explicitly. An idle connection does not keep the compute awake: the "terminating connection due to administrator command" error comes from connections that "sat idle long enough for the compute to suspend". https://neon.com/docs/connect/connection-errors
- So an idle single-server lock is lost on suspend, unless scale to zero is off or the app keeps querying [inference].

## 4. Supabase

| Mode | Host:port | IP | Named prepared statements |
|---|---|---|---|
| Direct | `db.<ref>.supabase.co:5432` | IPv6 (IPv4 with add-on) | Yes |
| Shared pooler (Supavisor), session | `*.pooler.supabase.com:5432` | IPv4 | Yes |
| Shared pooler, transaction | `*.pooler.supabase.com:6543` | IPv4 | **Documented as unsupported** |
| Dedicated pooler (PgBouncer, Pro+), transaction only | `db.<ref>.supabase.co:6543` | IPv6 (IPv4 with add-on) | Yes, PgBouncer 1.21+ |

Source: https://supabase.com/docs/guides/database/connecting-to-postgres

- Persistent backend: direct connection on IPv6, or shared pooler **session mode** on IPv4-only networks. Migrations: direct connection. Same page.
- Transaction mode loses `set`, session-level advisory locks and `listen`. Direct and session mode "support all four" limited features. Same page.
- node-postgres: the only instruction is to omit `name` from queries. https://supabase.com/kb/troubleshooting/disabling-prepared-statements-qL8lEL
- Supavisor has named-statement code "behind a feature flag"; the docs still say unsupported. https://github.com/supabase/supavisor/issues/69
- `options=-c search_path=` **is honoured** by Supavisor (#206, "This was fixed", 2026-12-03). Other settings in `options` are dropped (#1272). https://github.com/supabase/supavisor/issues/206 , https://github.com/supabase/supavisor/issues/1272
- Versions: the image repo builds **15, 17 and OrioleDB-17 only**, so no 16 or 18. https://github.com/supabase/postgres (README, `ansible/vars.yml`). An announced PG 18 date: UNVERIFIED (none found).

## 5. node-postgres

- Named statements are opt-in through `name`. https://node-postgres.com/features/queries#prepared-statements
- Without `name`, a query with values sends Parse with an empty name (`query.name || ''`), then Bind, Describe, Execute, Sync together [source]. https://github.com/brianc/node-postgres/blob/master/packages/pg/lib/query.js , https://github.com/brianc/node-postgres/blob/master/packages/pg-protocol/src/serializer.ts
- PostgreSQL: an empty string "selects the unnamed prepared statement", which lasts only until the next unnamed Parse. https://www.postgresql.org/docs/current/protocol-flow.html
- **Safe with PgBouncer transaction mode: yes** [inference]. Each query is self-contained up to Sync, and PgBouncer releases the server only at transaction end. Supabase's advice above agrees. I found no PgBouncer sentence that says this about unnamed statements.

## 6. Drizzle ORM

Versions read: `drizzle-orm` 0.45.4 and 1.0.0-rc.6, from npm.

**Prepared statements**
- `drizzle-orm/node-postgres` passes `name` only when you call `.prepare(name)`; ordinary queries are unnamed [source: `node-postgres/session.js`]. https://github.com/drizzle-team/drizzle-orm
- In 1.0 the name is optional: https://orm.drizzle.team/docs/v0-v1-changes . `.prepare()` without a name stays unnamed in rc.6 `node-postgres`; `true` generates a name [source].
- `prepare: false` is a **postgres.js** client option, not a `pg` one. https://orm.drizzle.team/docs/connect-supabase
- 1.0 also ships Drizzle's own driver, `drizzle-orm/postgres`, which turns prepared statements off when it sees port 6543. Same page. It is not the `pg` driver.

**Migrator**

| Question | 0.45.4 | 1.0.0-rc.6 | rc.7 branch (unreleased) |
|---|---|---|---|
| Lock against concurrent runs | **None** | **None** | None found |
| Transaction scope | All pending migrations in **one** transaction | Same | One **per migration** |
| `CREATE INDEX CONCURRENTLY` | Fails | Fails [tested] | `-- drizzle:no-transaction` |
| Refuses a DB newer than the code | **No** [tested] | **No** [tested] | UNVERIFIED |
| Down migrations | No | No | No sign found |
| Baseline an existing DB | No built-in command found | `drizzle-kit pull --init` | same |

- Lock: issue #874, open since 2023-07-10. Comment of 2026-11-23: "Still unprotected in 1.0.0-rc.6." https://github.com/drizzle-team/drizzle-orm/issues/874
- The schema and migrations table are created **outside** the transaction [source: `pg-core/dialect.js` (0.45.4), `up-migrations/pg-program.js` (rc.6)].
- CONCURRENTLY: issue #860, open since 2023-07-04. https://github.com/drizzle-team/drizzle-orm/issues/860 . 1.0 removed `.concurrently()` from the index builder: https://orm.drizzle.team/docs/v0-v1-changes
- rc.7 changes: PR #6770, merged to the `rc7` branch 2026-12-09. It also adds `migrate --status` and three columns to the migrations table. https://github.com/drizzle-team/drizzle-orm/pull/6770 . Release PR #6776 is open.
- Newer DB: the migrator only computes "local migrations missing from the DB" and ignores unknown DB rows. Exception: the one-time v0 to v1 table upgrade throws on unmatched rows [source: `up-migrations/pg-program.js`, `migrator.utils.js`].
- Down migrations: #2352 and #4005 open. https://github.com/drizzle-team/drizzle-orm/issues/2352
- Baseline: `--init` marks "the pulled schema as an applied migration in your database". https://orm.drizzle.team/docs/drizzle-kit-pull . It refuses if the DB already has migration rows or there is more than one local migration [source].
- 0.x skipped pending migrations dated before the last applied one (#5769). 1.0 "applies **every missing migration**, regardless of timestamp ordering". https://orm.drizzle.team/docs/v0-v1-changes

## 7. Drizzle 1.0 status

- **Not released.** npm `latest` is 0.45.4 (2026-10-08). https://www.npmjs.com/package/drizzle-orm
- No official date found. The home page shows "v1.0 release 99.6%". https://orm.drizzle.team/ . Question #5660 has no maintainer answer: https://github.com/drizzle-team/drizzle-orm/issues/5660

| Release | npm date |
|---|---|
| 1.0.0-beta.1 | 2025-11-03 |
| rc.1 | 2026-04-30 |
| rc.2 | 2026-05-05 |
| rc.3 | 2026-05-18 |
| rc.4 | 2026-06-27 |
| rc.5 | 2026-10-21 |
| rc.6 | 2026-11-20 |

**RCs still break APIs.** rc.5 lists more than 15 `[BREAKING]` items; rc.6 has its own "Breaking changes" section, including the `node-postgres` result decoding path. https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.5 , https://github.com/drizzle-team/drizzle-orm/releases/tag/v1.0.0-rc.6

**Breaking changes 0.45 to 1.0** (https://orm.drizzle.team/docs/v0-v1-changes)
- Relational Queries v1 removed; use `defineRelations()`. Explicit `undefined` filters throw.
- Migration folder v3: no `journal.json`, one folder per migration, `drizzle-kit drop` removed; convert with `drizzle-kit up`.
- Migrations table gains `name` and `applied_at`; matching is by folder name.
- Casing moves from `drizzle({ casing })` to `snakeCase.table(...)`.
- Validators move into `drizzle-orm/zod` and similar.
- `.array()` not chainable; `.generatedAlwaysAs()` takes SQL only; `.concurrently()` removed.
- `schemaFilter` now defaults to **all schemas**, not `public`.
- `DrizzleQueryError` omits parameters by default; `withReplicas` reads go to the primary.
- ESM only; Node `^20.19.0 || >=22.12.0`. https://orm.drizzle.team/docs/upgrade-v1

**Open upgrade bugs**
- #6589: the first `generate` after `up` rebuilds every partial index and check constraint. https://github.com/drizzle-team/drizzle-orm/issues/6589
- #6653: the migrations table upgrade ignores conflicting hashes. https://github.com/drizzle-team/drizzle-orm/issues/6653

**Project health**
- 1,442 open issues, 678 open PRs, 2,541 closed issues (GitHub API, 2026-12-24). Licence Apache-2.0. https://github.com/drizzle-team/drizzle-orm
- PlanetScale **hired the whole core team** (announced 2026-03-03). "Drizzle will remain an independent open source project with its own roadmap and goals." https://planetscale.com/blog/drizzle-joins-planetscale . Drizzle calls PlanetScale its "biggest backer" and still describes Drizzle LLC as its own legal entity, so this is a team hire; an acquisition of the company is UNVERIFIED. https://orm.drizzle.team/docs/sustainability

**0.x cadence.** 0.29 (2023-11) to 0.45 (2025-12): 17 minors in about 25 months. Several carried breaking changes: 0.30 (timestamp mapping), 0.31 (PG index API), 0.33 (some postgres.js users), 0.34 (Turso), 0.38 (types). https://github.com/drizzle-team/drizzle-orm/releases . 0.45.2 fixed a SQL injection flaw in `sql.identifier()` / `sql.as()`: https://github.com/drizzle-team/drizzle-orm/releases/tag/0.45.2

## 8. TypeScript 7

**Status: released and stable.** 7.0.2 on 2026-07-08; **7.1.2 on 2026-12-17, npm `latest`**. https://www.npmjs.com/package/typescript . "TypeScript 7.1 is now officially stable." https://devblogs.microsoft.com/typescript/announcing-typescript-7-1

**Compiler API**
- 7.0: "it does not ship with an API. We expect TypeScript 7.1 to ship with a new (and different) API". https://devblogs.microsoft.com/typescript/announcing-typescript-7-0
- 7.1 ships that API: `typescript/sync`, `/async`, `/fs`, `/ast`, `/ast/is`, `/ast/factory`. https://devblogs.microsoft.com/typescript/announcing-typescript-7-1
- `import ts from "typescript"` exports only the version in 7.1.2, so **`ts.createProgram` is gone** [source: package `exports`, `lib/version.d.cts`].
- Replacement: `new API().createProgram(files, options)`, then `program.checker`. The checker has `getTypeAtLocation`, `getSymbolAtLocation`, `getTypeOfSymbol`, `getPropertiesOfType`, `typeToString`, `isTypeAssignableTo`, `getAliasedSymbol` [source: `dist/api/sync/api.d.ts`]. Objects must be disposed.
- Stability: "After 7.1 stable, we intend to keep all API changes backward compatible during the 7.x series". https://github.com/microsoft/TypeScript/issues/64709

**TypeScript 6 support window**
- 6.0 is intended "to be the last release based on the current JavaScript codebase". https://devblogs.microsoft.com/typescript/announcing-typescript-6-0
- It is in maintenance mode with narrow merge criteria. https://github.com/microsoft/TypeScript/issues/62963 . Last patch: 6.0.3, 2026-04-16 (npm).
- An official end-of-support date: UNVERIFIED (none found).
- Bridge: `@typescript/typescript6` re-exports the 6.0 API and installs beside TS 7. https://devblogs.microsoft.com/typescript/announcing-typescript-7-0

**typescript-eslint**
- 8.77.0 supports TypeScript `>=4.8.4 <6.1.0`. https://typescript-eslint.io/users/dependency-versions
- TS 7.1 works only through opt-in `projectService.EXPERIMENTAL_backend: 'tsgo'` (PR #12803, merged 2026-11-10), and still needs TS 6 installed beside it. https://github.com/typescript-eslint/typescript-eslint/pull/12803 , https://typescript-eslint.io/packages/parser . Tracking issue #10940 is open.

**For the 264-line script** [inference; I did not read the script]: it runs unchanged on TS 6 or `@typescript/typescript6`. On TS 7.1 it needs a port, but the common checker calls have direct equivalents.

## Surprises

1. **`search_path` through `options` is the least portable thing the app does.** It errors on Neon's pooler and PgBouncer up to 1.25, is undocumented on RDS Proxy, works on Supavisor, and can be *silently wrong* on PgBouncer 1.26.x with PG 16/17, even in session mode. This affects A and B equally.
2. **The session-level lock needs a direct or session-mode connection, whichever option is chosen.** Neon's scale to zero and RDS Proxy's idle timeout can also drop it while the app is idle.
3. **Our runner's `pg_advisory_xact_lock` suits poolers.** RDS Proxy explicitly does not pin on it. Drizzle's migrator has no lock at all, after more than three years of an open issue.
4. **Drizzle's migrator does not notice a database newer than the code.** Both versions returned success in my test. If we need that guard, we must write it even with option B.
5. **Drizzle runs all pending migrations in one transaction, not one each.** That matches our runner today, but rc.7 changes it to one per migration.
6. **"Release candidate" does not mean API freeze for Drizzle.** rc.5 and rc.6 both broke APIs, and rc.7 changes the migrations table again.
7. **`prepare: false` is irrelevant to us.** It is a postgres.js option; `pg` and Drizzle over `pg` send unnamed statements by default.
8. **TypeScript 7 is no longer missing an API.** 7.1 shipped one a week ago, so the script's risk is a bounded port, not a dead end.
9. **Supabase offers neither PG 16 nor PG 18.** A 16/17/18 support matrix meets Supabase only at 17.

## Not checked
- Nothing was run against a real PgBouncer, RDS Proxy, Neon or Supabase instance.
- The concurrent-migration race was confirmed from source and issue #874, not reproduced.
