# Contributing

Thank you for contributing! This guide covers local development, testing, and what to check before opening a pull request. Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Local development

Requires Node.js 24 or later (24.11+, 26 recommended) and a local PostgreSQL (18 recommended, [installation](docs/postgresql.en.md)). To start one with Docker for development and tests:

```bash
docker run -d --name aigile-dev-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=aigile_test -p 127.0.0.1:5432:5432 postgres:18-alpine -c max_connections=300
docker exec aigile-dev-pg createdb -U postgres aigile
npm install
echo 'DATABASE_URL=postgres://postgres:test@127.0.0.1:5432/aigile' >> .env
npm start      # http://localhost:3000, project docs stored in ./data
```

Opening the app for the first time creates the "Default project" and an initial admin account (`admin`/`admin`; you must change the username and password on first login). In test mode (`AIGILE_TEST_PROJECTS=1`, or calling `createApp` directly), no default admin is created and the first registered user becomes admin.

## Testing

```bash
export AIGILE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/aigile_test   # PowerShell: $env:AIGILE_TEST_PG_URL = '…'
npm test                     # Full suite (server, unit and Playwright browser tests), listing failed and flaky tests at the end
npm test -- skill            # Run legacy script tests whose filenames match "skill"
node scripts/<name>-test.js  # Run one script test
```

- Tests spin up an isolated server in a temporary directory and never touch your `./data`.
- Tests run in parallel based on CPU cores: up to 6 server tests and 4 browser workers. Change this with `TEST_JOBS` and `PW_WORKERS`, for example `TEST_JOBS=2 PW_WORKERS=2 npm test`.
- A failed test is retried once. If the retry passes, it counts as passed and is listed as flaky (偶發).
- Tests needing two projects set `AIGILE_TEST_PROJECTS=1` so the server creates two fixed-code projects beforehand.
- Scripts ending in `-ui-test.js` drive headless Chrome or Edge; if no browser is installed locally, those scripts print why they skipped and `run-all` explicitly prints `略過 N 支畫面測試` (skipped N browser UI tests) at the end.
- All tests run on a real PostgreSQL. `AIGILE_TEST_PG_URL` may only point to this computer. Each test uses its own database, copied from a template (`src/node/test-database.ts`) and dropped afterwards.
- **Treat a flaky test as a real problem.** Rule out the product first: for several of the browser tests traced at the end of 2026, the page had decided something before all its data had arrived. CI keeps the trace of the first failure (`playwright-…`). Do not wait longer or retry more to hide it.
- Wait for the result, not for a fixed time: `until` or Playwright's `expect` for pages, `logged` for logs. Programs often write a file before they print the line.
- Start servers with `PORT=0` and read the address with `listeningAt`. Use `stopChild` to wait for a process to end.
- `node scripts/release-upgrade-check.mjs` creates a site with the real 2.1.1, upgrades it to this version, and checks that older databases are refused (run `git fetch --tags` first). `node scripts/ci/docker.mjs` walks through installation, backup and upgrades with real Docker. `node scripts/release-site-check.mjs` runs the real 2.1.1, fills a site through its API, upgrades it, compares what every kind of person sees, and keeps using it; `--large` also measures a large site. Run them when you change upgrades or deployment.
- Tests must only call local test code and local test databases.

## Before submitting a PR

1. All checks in a local `npm test` pass. CI runs only for pull requests into `main`, before a release, or when started by hand; other branches rely on the local result.
2. Include a test for every new feature or bug fix (for bugs, verify the test fails before your fix).
3. If you change AI integration docs or onboarding setup templates, run `node scripts/doc-rules-test.js` (rule guide max 7,000 chars; initial onboarding and reconnect guides max 7,500 chars per tool).
4. Write comments that explain behavior and design rationale; do not mention real person names, internal ticket IDs, or chat message IDs. Describe the feature or fix clearly in commit messages.
5. Changes to downloadable scripts in `public/` (`watcher.mjs`, `aigile-setup.mjs`, etc.) have their hashes verified automatically. When you touch the launcher or a script it bundles, run `node scripts/launcher-version-guard.mjs` to see whether its version has to go up. On `main` it compares with the last release, so run it before tagging too.
6. Any new or updated UI Chinese strings (`web/src`, `web/index.html`, server error messages) must have English translations in `public/i18n/en.js` (and React strings use `L()` / `t()`). Run `node scripts/i18n-scan.js` / `i18n-test` to verify. Message bodies and protocol tags (`[接單]`, `[完成]`, etc.) stay as-is.

## Backend code

The backend is TypeScript, Hono and Drizzle. Where files go, and why, is in [Backend architecture](docs/backend-architecture.md) (in Chinese).

- Write new APIs with TypeScript, Hono and Drizzle, following `src/projects/project-templates.ts`: one file per feature, exporting a function that takes its dependencies and returns a `new Hono<ApiEnv>()`. Connect its dependencies in `src/core/`, then add it to the list of APIs in `core.ts`, where the first one registered wins. If other code needs more than the routes, return `{ routes, … }` (see `src/messages/push.ts`).
- Sign-in, workspaces, project isolation and the restore lock are handled by `src/gate.ts`. A module only checks its own permission (for example `requireAdmin`) and never parses tokens. Every API needs sign-in unless it is listed in the module's `OPEN_…_ROUTES`, in `OPEN_ROUTES` of `core.ts` and in `scripts/gate-contract-test.js`.
- Always return data with `c.json()`. `src/gate.ts` uses it to remove other members' projects that the caller is not in, and to mark text written by people when an AI reads it. `new Response(JSON.stringify(…))` skips both. This is not a permission check: the query itself must still select only what the caller may see.
- To fail, `throw new ApiError(status, code, message in Chinese)`. A module must not set `onError`, which would make a failed write count as a success, or use `app.all`, which may run after `src/gate.ts` checked the permissions of a different API, and answers 404 when no other path matches.
- Read query parameters with `queryOf(c)` from `api.ts`, not `c.req.query()`. The two treat broken percent encoding differently.
- Validate input that has a fixed shape with zod. When rewriting an API, keep its defaults, error codes and order of checks: write the test and run it against the old code first. With `scripts/contract-kit.mjs`, run it once on each version with `CONTRACT_LOG` set and compare the two logs.
- The first registered path wins, so register fixed paths (`/api/files/audit`) before paths with parameters (`/api/files/:id`).
- Feature code in `src/` uses Web standard APIs only (Node types are not included). Code that needs files, sockets or the database driver goes in `src/node/`; `server-main.js` loads it and passes it to `createApp`. Lint rejects feature code that imports `src/node/` or a `node:` module.
- Use type syntax that can simply be removed (no `enum` or constructor parameter properties), and write file extensions in imports.
- `src/core/` only connects modules; rules belong in the modules.
- `npm run server:check` checks types, lint and format.

## Queries: Drizzle

Every query uses Drizzle (1.0 release candidate, pinned).

- A module receives `orm` (`src/db/client.ts`) and imports tables from `src/db/schema.ts`. Write queries where they are used.
- **There is no `db.transaction`**: the request already is a transaction. Drizzle statements run inside it and respect the restore lock.
- Use `anyOf(column, list)` instead of `inArray` when a list can grow: `inArray` sends one parameter per value and fails above 65,535.
- `await` every query. A forgotten one never runs; `npm run server:check` rejects it.
- Database errors are wrapped. Use `databaseError(error).code` to read a code such as 23505.
- Columns with fixed values use `text({ enum: … })`, JSON columns `json<Content>()`. First check that the database holds nothing else.
- Use `` sql`…` `` with a test when Drizzle would be harder to read. Add `.mapWith(Number)` to computed numbers.
- To upgrade Drizzle, change `drizzle-orm` and `drizzle-kit` to the same version, run `npm run db:schema`, look for changes in `schema.sql`, then run all tests.

## Transactions and SQL text

Features use Drizzle and only receive `orm` and `db.batch`. The `?` parameters below are for tests and the database layer; the rules about transactions apply to every module.

- Write PostgreSQL that runs on 17 and later. Always use `?` for parameters; never put values into the text. The adapter (`src/node/db-pg.ts`) only numbers the `?` and sends the rest as it is, so use `jsonb_exists()` instead of the jsonb operator `?`.
- A list is one parameter: `id = ANY(?)` or `id <> ALL(?)` with an array. To insert many rows, use `FROM json_array_elements(?::json)` with JSON text.
- Use `ILIKE` when case must not matter. It cannot use ordinary indexes, so use `LIKE` or a range (`key >= 'a:' AND key < 'a;'`) on large tables.
- Skip existing rows with `ON CONFLICT DO NOTHING`. Read back a write with `RETURNING`.
- Writes that belong together go into one `db.batch`. Do not open your own connection or pool: that goes around the restore lock and the workspace protection.
- **A request that writes is one database transaction** (`src/request-transaction.ts`). Reading a value, changing it and saving it back is safe: the transaction takes a lock first, so one request writes at a time, even with two servers. To do this in a GET, add it to `QUEUED_READS` (see `src/themes/theme-jobs.ts`).
- Throwing an `ApiError` rolls everything back, like any other error, so there is nothing to clean up. For what must stay (wrong guesses, audit entries, a step already handed to a leader), call `keepSoFar()` right after writing it: everything up to there survives a later refusal. First check that no other write before it would be kept too.
- When a request calls another API and that one fails, only its own writes roll back.
- Background work starts after the commit, so it is lost if the server stops right then. If it must happen, make "should have been done" visible in the database and let the schedule catch up (see `catchUp` in `cloud-runs.ts`).
- When a request waits for something outside the database (HTTP, directory, model, password hash), wrap that in `outsideTransaction()`, or it blocks every other writer. It commits what was written so far and starts a new transaction afterwards, so read the data you change again. PostgreSQL ends a transaction that idles for more than 30 seconds.
- Use `afterCommit()` for anything that cannot be taken back, such as notifications. `live`, doorbells and background work already do.
- Types do not check SQL text, so a test has to run every statement.

## Dependencies

The rule is **minimal and justified**, not zero.

- Use what the platform already provides when it is enough, for example `fetch`, Web Crypto and `node:test`.
- Use a well-maintained library when it clearly improves maintainability, correctness, security or developer productivity. Do not write your own copy instead.
- Say in the PR why the package is needed and why built-in features are not enough.
- Packages the server needs to run go in `dependencies` with an exact version. Packages only one feature needs go in `optionalDependencies`, with a clear message when they are missing. Everything else goes in `devDependencies`.
- Exception: `public/*.mjs` and `packages/aigile-launcher` are downloaded to members' computers and run without `npm install`, so they use Node built-ins only.

## Database schema changes

`src/db/schema.ts` is the single source of the database structure (functions, triggers and views are in `src/db/extras.sql`). Every change needs three steps:

1. Add `migrations/NNN_description.sql` with the next three-digit number (from `053`; earlier ones are part of `schema.sql`) and lowercase English description (e.g., `054_add_nickname.sql`). Published migrations are append-only; add a new migration to fix an earlier one.
2. Change `src/db/schema.ts`.
3. Run `npm run db:schema` to regenerate `src/schema.sql`. New sites are created from it, with existing migrations marked as applied. `npm run server:check` and CI fail if you forget, and `migration-safety-test` fails if the migration and the schema differ.

- The server applies pending migrations at startup, all in one transaction; on failure it rolls back, prints the filename and error, and exits. When two servers start together, the second waits for the first. An old program refuses a database that is newer than itself. Applied migrations are recorded in `schema_migrations`.
- Write columns like the existing ones: `TEXT COLLATE "C"` for text, `BIGINT` for numbers and millisecond timestamps, and `rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE` first.
- Use `ALTER TABLE` instead of rebuilding with `DROP TABLE`. If you really have to copy rows, list the columns in both `INSERT` and `SELECT` and **never use `SELECT *`**: on sites upgraded from an older version, 13 tables have a different column order from `schema.sql`, so values would land in the wrong column.
- A new `NOT NULL` column on a table with data needs a default, or a step that fills it first.
- Commands that cannot run in a transaction, such as `CREATE INDEX CONCURRENTLY` or `VACUUM`, do not work in a migration.
- `migration-safety-test` runs every new migration on sites that contain data, compares the data, and checks that the structure matches a fresh install. If a migration is meant to delete or change existing rows, copy the lines the test reports into `INTENDED` with the reason. The rows are generated, so a migration with a specific `WHERE` condition needs its own test.
- Tests: `migrations-test` covers fresh installs, upgrades from old versions, idempotent restarts, and rollback; `schema-test` ensures `schema.sql` matches every column and index added by migrations.

## Manual checks after release

Automated tests do not query GitHub for new versions, so check this once after a release:

- Verify update notifications in Admin › Settings › System (set `UPDATE_CHECK=0` to disable).

## License

Contributions are released under this project's [MIT License](LICENSE).
