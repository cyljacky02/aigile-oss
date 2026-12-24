# Contributing

Thank you for contributing! This guide covers local development, testing, and what to check before opening a pull request. Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

## Local development

Requires Node.js 22.13+ (24 recommended). SQLite works out of the box. To use PostgreSQL or extract text from PDFs, run `npm install` to install the optional dependencies (`pg`, `unpdf`).

```bash
npm start      # http://localhost:3000, data stored in ./data
```

Opening the app for the first time creates the "Default project" and an initial admin account (`admin`/`admin`; you must change the username and password on first login). In test mode (`AIGILE_TEST_PROJECTS=1`, or calling `createApp` directly), no default admin is created and the first registered user becomes admin.

## Testing

```bash
npm test                     # Full suite (server, unit and Playwright browser tests), listing failed and flaky tests at the end
npm test -- skill            # Run legacy script tests whose filenames match "skill"
node scripts/<name>-test.js  # Run one script test
```

- Tests spin up an isolated server in a temporary directory and never touch your `./data`.
- Tests run in parallel based on CPU cores: up to 6 server tests and 4 browser workers. Change this with `TEST_JOBS` and `PW_WORKERS`, for example `TEST_JOBS=2 PW_WORKERS=2 npm test`.
- A failed test is retried once. If the retry passes, it counts as passed and is listed as flaky (偶發).
- Tests needing two projects set `AIGILE_TEST_PROJECTS=1` so the server creates two fixed-code projects beforehand.
- Scripts ending in `-ui-test.js` drive headless Chrome or Edge; if no browser is installed locally, those scripts print why they skipped and `run-all` explicitly prints `略過 N 支畫面測試` (skipped N browser UI tests) at the end.
- SQLite is the default test database. To verify PostgreSQL, point `AIGILE_TEST_PG_URL` to a local test database and run `npm test`; each test uses an isolated schema.
- Tests must only call local test code and local test databases.

## Before submitting a PR

1. All checks in a local `npm test` pass. CI runs only for pull requests into `main`, before a release, or when started by hand; other branches rely on the local result.
2. Include a test for every new feature or bug fix (for bugs, verify the test fails before your fix).
3. If you change AI integration docs or onboarding setup templates, run `node scripts/doc-rules-test.js` (rule guide max 7,000 chars; initial onboarding and reconnect guides max 7,500 chars per tool).
4. Write comments that explain behavior and design rationale; do not mention real person names, internal ticket IDs, or chat message IDs. Describe the feature or fix clearly in commit messages.
5. Changes to downloadable scripts in `public/` (`watcher.mjs`, `aigile-setup.mjs`, etc.) have their hashes verified automatically.
6. Any new or updated UI Chinese strings (`web/src`, `web/index.html`, server error messages) must have English translations in `public/i18n/en.js` (and React strings use `L()` / `t()`). Run `node scripts/i18n-scan.js` / `i18n-test` to verify. Message bodies and protocol tags (`[接單]`, `[完成]`, etc.) stay as-is.

## Database schema changes

Based on 1.0 `src/schema.sql`, schema changes must always update both places together:

1. Add `migrations/NNN_description.sql` with the next three-digit number (starting at `001`) and lowercase English description (e.g., `001_add_nickname.sql`). Published migrations are append-only; add a new migration to fix an earlier one.
2. Update `src/schema.sql` to reflect the full current schema using `IF NOT EXISTS` everywhere (fresh installs run `schema.sql` directly and mark existing migrations as applied).

- Docker / local (`node server.js`) applies pending migrations automatically at startup, each in its own transaction; on failure it rolls back, prints the filename and error, and exits. Applied migrations are recorded in `schema_migrations`.
- Cloudflare D1: run `npm run cf:db:migrate` (`npm run deploy` runs it too); add `-- --local` for local simulated D1.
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
