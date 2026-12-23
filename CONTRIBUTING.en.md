# Contributing

Thank you for contributing! This guide covers local development, testing, and what to check before opening a pull request. Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Local development

Requires Node.js 22.13+ (24 recommended). `npm start` installs the packages it needs, so SQLite works out of the box. To run tests, use PostgreSQL or extract text from PDFs, run `npm install` first.

```bash
npm start      # http://localhost:3000, data stored in ./data
```

Opening the app for the first time creates the "Default project" and an initial admin account (`admin`/`admin`; you must change the username and password on first login). In test mode (`AIGILE_TEST_PROJECTS=1`, or calling `createApp` directly), no default admin is created and the first registered user becomes admin.

## Testing

```bash
npm test                     # Full suite (~263 scripts + React unit tests + Playwright UI tests on both frontends; ~20 min in CI), printing failures at the end
npm test -- skill            # Run legacy script tests whose filenames match "skill"
node scripts/<name>-test.js  # Run one script test (Node 22.18+; on older versions use npm test -- <name>)
```

- Tests spin up an isolated server in a temporary directory and never touch your `./data`.
- Tests needing two projects set `AIGILE_TEST_PROJECTS=1` so the server creates two fixed-code projects beforehand.
- Scripts ending in `-ui-test.js` drive headless Chrome or Edge; if no browser is installed locally, those scripts print why they skipped and `run-all` explicitly prints `略過 N 支畫面測試` (skipped N browser UI tests) at the end.
- SQLite is the default test database. To verify PostgreSQL, point `AIGILE_TEST_PG_URL` to a local test database and run `npm test`; each test uses an isolated schema.
- Tests must only call local test code and local test databases.

## Before submitting a PR

1. All checks in `npm test` pass.
2. Include a test for every new feature or bug fix (for bugs, verify the test fails before your fix).
3. If you change AI integration docs or onboarding setup templates, run `node scripts/doc-rules-test.js` (rule guide max 7,000 chars; initial onboarding and reconnect guides max 7,500 chars per tool).
4. Write comments that explain behavior and design rationale; do not mention real person names, internal ticket IDs, or chat message IDs. Describe the feature or fix clearly in commit messages.
5. Changes to downloadable scripts in `public/` (`watcher.mjs`, `aigile-setup.mjs`, etc.) have their hashes verified automatically.
6. Any new or updated UI Chinese strings (`web/src`, `web/index.html`, server error messages) must have English translations in `public/i18n/en.js` (and React strings use `L()` / `t()`). Run `node scripts/i18n-scan.js` / `i18n-test` to verify. Message bodies and protocol tags (`[接單]`, `[完成]`, etc.) stay as-is.

## Backend code

The backend is moving from JavaScript to TypeScript and Hono one feature at a time. The design, the reasons and what is left are in [Backend architecture](docs/backend-architecture.md) (in Chinese).

- Write new APIs in TypeScript, following `src/audit-log.ts`: one file per feature, exporting a function that takes its dependencies and returns a `new Hono<ApiEnv>()`, mounted in `core.js` with `api.route('/', …)`. If other code needs more than the routes, return `{ routes, … }` (see `src/push.ts`). Editing an existing JavaScript API does not mean you have to migrate it.
- Sign-in, workspaces, project isolation and the restore lock are handled by `guard` in `core.js` for both styles. A module only checks its own permission (for example `requireAdmin`) and never parses tokens. TypeScript modules always require sign-in; for now an API without sign-in must use `route(…, { open: true })`.
- Always return data with `c.json()`. `guard` uses it to remove other members' projects that the caller is not in, and to mark text written by people when an AI reads it. `new Response(JSON.stringify(…))` skips both. This is not a permission check: the query itself must still select only what the caller may see.
- To fail, `throw new ApiError(status, code, message in Chinese)`. A module must not set `onError`, which would make a failed write count as a success, or use `app.all`, which may run after `guard` checked the permissions of a different API, and answers 404 when no other path matches.
- Read query parameters with `queryOf(c)` from `api.ts`, not `c.req.query()`. The two treat broken percent encoding differently.
- Validate input that has a fixed shape with zod. When migrating an API, keep its defaults, error codes and order of checks: write the test and run it against the old code first. With `scripts/contract-kit.mjs`, run it once on each version with `CONTRACT_LOG` set and compare the two logs.
- The first registered path wins, so register fixed paths (`/api/files/audit`) before paths with parameters (`/api/files/:id`).
- `src/*.ts` runs on both Node and Workers: use Web standard APIs only, use type syntax that can simply be removed (no `enum` or constructor parameter properties), and write file extensions in imports.
- `/api/response-items` calls the handlers of 8 other JavaScript APIs directly (see `source` in `core.js`). When you migrate one of them, extract its query into a function both can use (for example `pendingRequests` in `join.ts`).
- Type rows with `Row<"table", "column" | …>` from `api.ts`, and wrap columns from a `LEFT JOIN` in `Joined<…>`. Do not write your own interface. This only guarantees that names and types match `schema.sql`, not that the SQL selects those columns, so a test has to run every statement.
- `npm run server:check` checks types, lint and format, and finds undefined names in `src/*.js`. `node scripts/worker-smoke.mjs` runs the Workers build in local workerd.

## Dependencies

The rule is **minimal and justified**, not zero.

- Use what the platform already provides when it is enough, for example `fetch`, Web Crypto and `node:sqlite`.
- Use a well-maintained library when it clearly improves maintainability, correctness, security or developer productivity. Do not write your own copy instead.
- Say in the PR why the package is needed and why built-in features are not enough.
- Packages the server needs to run go in `dependencies` with an exact version, and must work on both Node and Workers. Packages only one feature needs go in `optionalDependencies`, with a clear message when they are missing. Everything else goes in `devDependencies`.
- Exception: `public/*.mjs` and `packages/aigile-launcher` are downloaded to members' computers and run without `npm install`, so they use Node built-ins only.

## Database schema changes

Based on 1.0 `src/schema.sql`, schema changes must always do all three together:

1. Add `migrations/NNN_description.sql` with the next three-digit number (starting at `001`) and lowercase English description (e.g., `001_add_nickname.sql`). Published migrations are append-only; add a new migration to fix an earlier one.
2. Update `src/schema.sql` to reflect the full current schema using `IF NOT EXISTS` everywhere (fresh installs run `schema.sql` directly and mark existing migrations as applied).
3. Run `node scripts/db-tables.mjs` to regenerate `src/db-tables.ts`, the TypeScript row types. `npm run server:check` and CI fail if you forget.

- Docker / local (`node server.js`) applies pending migrations automatically at startup, each in its own transaction; on failure it rolls back, prints the filename and error, and exits. Applied migrations are recorded in `schema_migrations`.
- Cloudflare D1: run `npm run cf:db:migrate` (`npm run deploy` runs it too); add `-- --local` for local simulated D1.
- **Do not rebuild a table with a plain `DROP TABLE`.** Foreign keys are on during a migration, so rows that reference the table may be deleted or cleared, and not always with an error. Use `ALTER TABLE` when it can do the job. When SQLite really needs a rebuild, follow `scripts/fixtures/rebuild-messages.sql` and `rebuild-cards.sql`:
  1. Drop the views and triggers that use the table. `schema.sql` recreates them after the upgrade.
  2. Move the rows that reference the table into `keep_…` tables and delete the originals, and save the autoincrement counter (`sqlite_sequence`). `PRAGMA defer_foreign_keys` is not enough.
  3. Create `…_new`, copy, `DROP`, rename. List the columns in both `INSERT` and `SELECT`; **never use `SELECT *`**: on sites upgraded from an older version, 13 tables have a different column order from `schema.sql`, so values would land in the wrong column.
  4. Put the rows and the counter back and drop the `keep_…` tables.
  5. Write a separate `migrations/pg/NNN_description.sql` for PostgreSQL. One `ALTER TABLE` is usually enough.
- `migration-safety-test` runs every new migration on sites that contain data, compares the data, and checks that the structure matches a fresh install. If a migration is meant to delete or change existing rows, copy the lines the test reports into `INTENDED` with the reason. The rows are generated, so a migration with a specific `WHERE` condition needs its own test.
- Tests: `migrations-test` covers fresh installs, 1.0 upgrades, idempotent restarts, and rollback; `schema-test` ensures `schema.sql` matches every column and index added by migrations.

## Manual checks after release

Automated tests cannot press "Deploy to Cloudflare" or verify GitHub integration directly. After the first public push or changes to `wrangler.toml` / `package.json` `deploy` / `cloudflare` config, verify with a fresh Cloudflare account:

1. Open the README "Deploy to Cloudflare" button and verify it binds `DB` (D1) and `DOCS` (R2) with descriptions matching `package.json`.
2. Verify it prompts for `ADMIN_PASSWORD` and `ROOM_CODE` (from `.dev.vars.example`).
3. Confirm `npm run deploy` runs `node scripts/migrate.js` successfully in the build log.
4. Open the deployed site, sign in as `admin`, update username/password, and complete first-run setup.
5. Upload and download a project document to verify R2, post a message, and create a card.
6. Verify deployment without `[[r2_buckets]]` works as documented in the README.
7. Verify update notifications in Admin › Settings › System (set `UPDATE_CHECK=0` to disable).

## License

Contributions are released under this project's [MIT License](LICENSE).
