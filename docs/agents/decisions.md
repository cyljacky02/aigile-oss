# Fork maintenance decisions

## 2027-01-02 — Unstable tests are traced, and every test has its own database

The owner asked for all unstable tests to be diagnosed and fixed. 2,486 CI jobs were read and the tests repeated on GitHub's machines (#153).

- **Retries stay, but a test that needs one is a defect to trace.** Several of them had found real problems in the product. Ignoring such tests would have hidden these.
- **Every test gets a database copied from a template**, instead of a schema built from nothing in a shared one. In two CI runs all test jobs together took 16% less time than the average of nine runs before.
- **Not done: one advisory lock per schema for migrations.** It saved a third of the setup time with three at once and almost nothing with eight, and old and new versions would have used different locks.
- **Not done: simulating time and network for the whole server.** No failure found so far needs it. Reopen if one that depends only on timing cannot be reproduced by repeating the test.

## 2027-01-02 — Release 3.1.1

The owner approved merging #149, #150 and #151, and releasing them as 3.1.1.

- **An interrupted knowledge base document is tried once more, not without limit**, so a file that crashes the server cannot do so at every start.
- **Push messages lost when a server stops are not sent later.** The message is still in the inbox, and a late push would be out of date.

## 2027-01-02 — The backup and restore pages stay in 3.1

The owner approved this, and merging #147 and releasing 3.1.0 (#148).

- 3.1 already changes where documents are stored, so a second way to back up is safer for now.
- This postpones "`pg_dump` becomes the only backup in 3.1" (2026-12-30). Removing the pages is still the plan, in a later version, and needs the owner's approval then.

## 2027-01-02 — Project documents in PostgreSQL, and the master key stays optional for one server

The owner approved both, and merging #145 and #146.

- **Documents** move into the table that already holds message attachments. The move runs by itself after the upgrade, and the files on disk stay. Accepted cost: a larger database backup, about 6 seconds for 300 MB with `zstd` and 33 with the default compression.
- **The master key never goes into the database**, because a database backup would then open every saved key. The database holds a fingerprint, so a server with a missing or wrong key says so and stops. `AIGILE_MASTER_KEY_RESET=1` accepts a new key when the old one is lost.
- **`AIGILE_MASTER_KEY` is only required with several servers.** This replaces "`AIGILE_MASTER_KEY` becomes required" (2026-12-30), which would have stopped existing sites from starting.

Reconsider object storage at about 50 GB of documents, as before.

## 2027-01-01 — Permission caches are checked on every request, not removed

The owner approved the approach in [the proposal after 3.0](../research/after-3.0-architecture.md), section 4: each request compares a fingerprint of the saved permission settings with the one in memory and reads them again when it differs.

- **This replaces "`access_grants` is the only permission source, without caches"** in the 3.1 plan (2026-12-30). Permissions stay in the settings they are in now.
- Measured with two servers: a person made read-only could write through the other server for 10 seconds; with the prototype, 4 milliseconds.
- Before it ships: test with many more members and projects than the prototype's 20 and 2, and keep the two-server test.

Reopen if a feature needs to query permissions in SQL, or if the check becomes slow on a large site.

## 2027-01-01 — Merge the fixes after 3.0 and prepare 3.0.1

The owner approved merging #143 once every CI check passes: a refused request changes nothing, wrong content gets a 400, cloud AIs catch up on missed messages, and the bugs left in #62. It changes some answers of the API. Publishing 3.0.1 still needs the owner's approval. Scope: that pull request only.

## 2027-01-01 — Merge the cloud AI and backup fixes before 3.0

The owner approved merging #140: cloud AIs keep working after a restart, 3.0 accepts backups from 2.0.0 and later, and CI checks the upgrade with a 2.1.1 site. Scope: that pull request only. Releasing 3.0 still needs the owner's approval.

## 2027-01-01 — Test the 3.0 upgrade with a made-up site

The owner chose a made-up 2.1.1 site over a copy of real data. The real 2.1.1 application creates it, so that stored formats are real. Reopen if someone reports an upgrade problem that this site does not show.

## 2027-01-01 — Node.js 24 or later

The owner dropped support for Node.js 22. The server needs 24.11 or later, the first long-term release of 24. Node.js 26 is recommended and is what the Docker image uses, because it is supported longest (April 2029). CI runs the full suite on both. The launcher keeps 22, because it runs on people's own computers. Reopen before Node.js 24 reaches its end of life in April 2028.

## 2027-01-01 — Fixes before 3.0

The owner approved merging the restore fix (#135), the approval fix (#137), and a set of stricter access checks for computers, model settings, addresses and card flows. They apply to these changes only. Approving a commit now compares versions, like push and deploy, when the card has one. Release 3.0 soon after; the release itself still needs the owner's approval. Reopen if the version check blocks a normal way of working.

## 2027-01-01 — Larger pull requests and fewer full test runs for #62

The owner asked for bigger steps, because too much time went into full test runs and CI.

- Move a whole feature in one pull request, for example all of login, instead of splitting it into parts.
- Run only the related tests locally. The full suite runs once, in CI.

The conditions for merging without asking stay the same: every CI check passes, no migration, no change to stored data, and the same API. Reopen if problems start reaching `main` that a local full run would have caught.

## 2026-12-31 — Merge the oversized request fix once CI passes

The owner approved merging the fix for oversized card requests as soon as the full test run and every CI check pass. Without it, one request over the size limit that does not declare its length blocks every write for about 30 seconds.

It ships with 3.0. 2.1.1 gets no separate release: there only the sender's own request hangs.

Scope: this pull request only.

## 2026-12-31 — Merge two bug fixes once CI passes

The owner approved merging these two fixes as soon as every CI check passes. Both ship with 3.0.

- Card APIs accept the same spellings of a card number everywhere.
- A new site creates only one default project, even when several requests arrive at once.

Scope: these two pull requests only. Ask again if a fix needs a migration or changes more of the API than described here.

## 2026-12-31 — Merge #98 with two small API differences

The owner approved merging #98 (writing cards, #62) once every CI check passes, although two edge cases differ from before: an unexpected database error in a batch status change is reported as `ERROR` instead of the PostgreSQL code, and decision-only text sent with a normal card is ignored even when it is too long. This covers #98 only. The standing permission for other #62 PRs still requires that the API behaves the same.

## 2026-12-30 — Agents merge the #62 pull requests

The owner allowed agents to merge pull requests that move features to Hono, TypeScript and Drizzle (#62) into `main` without asking each time. All of these must hold:

- every CI check passes,
- stored data does not change and there is no migration,
- the API behaves the same.

Migrations, releases and anything outside #62 still need the owner. Reopen if one of these merges breaks something for users.

## 2026-12-30 — Hono, TypeScript and Drizzle are the target stack

The owner set Hono, TypeScript and Drizzle ORM as the definitive backend stack. This is not a trial: whether to use Drizzle is not evaluated again.

- **Start on the 1.0 release candidate** (1.0.0-rc.6), pinned to an exact version. A final 1.0 is not a condition. The owner accepts breaking changes between candidates and the work to follow them.
- **`src/db/schema.ts` is the only schema that people edit.** `src/schema.sql` is generated from it.
- **Everything moves**, one feature per PR, after 3.0. New modules use the stack from the start.
- **Our own runner executes migrations**, because Drizzle's failed when several servers started at once. Drizzle's `transaction` is not available to modules: a request already is one.

This replaces "No Drizzle and no big TypeScript conversion" in the entry below. 3.0 (#81) ships without Drizzle.

## 2026-12-30 — PostgreSQL as the only store and coordinator

The owner approved [the target backend](../backend-target.md):

- **Request transactions replace the write queue in 3.0**, before release.
- **No Drizzle and no big TypeScript conversion.** Keep native SQL; use TypeScript for new and changed modules. This replaces "One backend modernization: TypeScript, Hono, Zod and Drizzle" (2026-12-24, on `research/greenfield-data-layer`) and issue #62.
- **`pg_dump` becomes the only backup** in 3.1, after documents move to PostgreSQL. The backup and restore pages go away.
- **Project documents move into PostgreSQL** in 3.1, and `AIGILE_MASTER_KEY` becomes required. Reconsider object storage at about 50 GB.
- **3.0 upgrades only from 2.1.1**, with one baseline instead of the old migrations.
- **There is no SQLite or D1 data to keep.** No further 2.1.x release, no import tools, no fix for them, and no startup check for leftover SQLite files. This replaces the import point in the entry below.
- **Windows stays a supported server host** and stays in CI. This replaces the Windows point in the entry below.

Merging into `main` and releasing still need the owner. Reopen if a site with SQLite or D1 data turns up.

## 2026-12-30 — PostgreSQL only ships first, on its own

The owner agreed to these scope decisions. PostgreSQL 17 is the minimum and 18 the default; Node.js is the only runtime.

- **Start from `integrate/backend-modernization`.** Merge `main` into it instead of removing SQLite, D1, Hyperdrive and Workers again.
- **Release PostgreSQL-only before any rewrite of the data layer.** This replaces "one coordinated release" (2026-12-24, on `research/greenfield-data-layer`).
- **No SQLite or D1 import tools in the new version.** Those sites move to PostgreSQL with 2.1.1 first, then upgrade. The server still refuses to start when it finds SQLite data that was not moved. Before removing the tools, check that 2.1.1 imports text with NUL characters completely.
- **Stop merging `alansid/aigile-oss`** and turn off the nightly sync. Port wanted fixes by hand. This replaces the upstream part of "Product main and independent releases" (2026-12-18).
- **One running server per database in this phase.** More than one is a later step.
- **Keep Windows as a server host until deployment moves to containers**, if a real server runs on it. The owner has not yet said whether one does.
- **Remove Supabase Realtime.** Clients use the built-in live channel and fall back to polling. Turnstile stays: it does not depend on Workers.

This replaces "SQLite on a single host is the primary deployment" (2026-12-22). Reopen if a site with data that matters cannot take the 2.1.1 route.

## 2026-12-24 — CI runs the suite in parts

Each platform runs one server job and two browser jobs. The owner chose two browser parts after trial runs: 11.4 minutes for one pull request, 29.1 without the split. Two pull requests at once still took 11.2 minutes each. With three parts, one took 10.7 minutes, but two at once took 12.4 and 11.5 because GitHub runs at most 20 jobs at a time for this account. Reopen if the Windows server job, now the slowest at 10 to 11 minutes, is split or gets much faster.

## 2026-12-24 — A test that passes on retry counts as passed

The owner accepted that `npm test` retries a failed test once and counts it as passed if the retry passes. Server tests used to fail the run in that case, which made agents look for defects in their own change. The run lists every such test as 偶發 (Playwright: flaky). Report those names; fix them separately unless the change caused them. Reopen if a real defect was hidden this way.

## 2026-12-24 — Joining a project makes an admin a member, with or without a project role

The owner decided that an admin who joined a project is a member like anyone else: listed, counted, mentionable, assignable and notified by `@all`, whether or not they have a project role. An admin who can only access or manage a project without joining is not a member and gets no `@all` notification. This replaces the older rule that hid admins without a project role. A project role is a job title and never decides membership. Creating a project joins its creator, and a cross-project role joins every project that is not private, so those admins start receiving `@all` there. They stop by leaving the project; with a cross-project role, another admin has to turn that role off first. Reopen if admins report unwanted notifications.

## 2026-12-24 — Shared card order on the board

- Unfinished columns use one manual card order per project, shared by everyone. It replaces sorting by recent activity there. Done and Archived stay sorted by time. Position expresses importance; there is no priority field.
- Human project members who can edit may reorder, including workflow cards within a column. AI members can read the order but not change it. Moving workflow cards and notes between columns keeps its existing rules.
- New cards, and cards that change column without a drop position, go to the top. A dropped card stays where it was dropped. With filters on, it goes directly before the visible card below it.
- Desktop uses drag. Move up, move down and move to top cover narrow screens and keyboards. Touch drag is out of scope.
- Reordering writes no card log, sends no notification and does not count as activity. The board load limit stays, but cards at the top of each column load first.

Reopen if teams ask for personal orders, a priority field, or AI reordering.

## 2026-12-24 — Local tests during development, CI only before main

The owner chose a full local `npm test` as the check during development. Full CI takes 20 to 30 minutes and has flaky tests, so it runs only for pull requests into `main`, before a release, and by hand.

- Feature work and merges into `integrate/*` need a passing local `npm test` on the final commit. Do not start or wait for CI there unless the owner asks.
- Open a pull request into `main` only when the work is ready to merge. `main` stays protected, so full CI must pass; fix what it finds then.
- When a test fails, run it alone and check whether the change touches it before treating it as your own defect. Report flaky tests by name.

Windows and PostgreSQL problems can now surface late, at the pull request into `main`. Reopen if that happens often.

## 2026-12-24 — Skip the Intel macOS CI job

The owner asked to skip `test (macos-15-intel)`. GitHub did not assign a runner for it on #61, so it failed without running a step. The name stays as a skipped job because main requires it. This applies to every CI run, including the one before a release, so nothing is tested on macOS. Reopen if a macOS-only defect is reported or a reliable macOS runner is available.

Later the same day the owner approved removing `test (macos-15-intel)` from the required checks on main, so the skipped job is no longer needed there and can be dropped. Before the skip, `messages-regression.spec.ts:186` failed twice on that runner in one run of #74, without a known cause.
## 2026-12-23 — No macOS in CI

The owner dropped every macOS job from CI: the server is never deployed there, and the owner's Mac is enough. CI runs on Linux and Windows. Members do run the watcher, launcher and setup scripts on Macs, so run the server suite on a Mac before a release that changes `public/*.mjs` or `packages/aigile-launcher`. Reopen if the server is to be supported on macOS.

## 2026-12-23 — PostgreSQL only, Node.js only

The owner decided that PostgreSQL is the only supported runtime database and Node.js the only backend runtime. SQLite as a runtime database, Cloudflare Workers, D1, Hyperdrive and their deployment tooling are discontinued. This is approved, not up for evaluation. It replaces "SQLite on a single host is the primary deployment" (2026-12-22) and "Generated types now, Kysely decided in 2.5, no Drizzle" (2026-12-23, below).

- **Fixed:** Node.js, TypeScript for new and moved modules, Hono, Zod, PostgreSQL through `pg` and `DATABASE_URL`, native PostgreSQL SQL. PostgreSQL 18 for new installations and development. Older supported versions are not dropped without the owner.
- **Open, owner decides from an ADR:** ORM or query builder, who owns the schema, migration tooling. Drizzle is evaluated again because its constraints changed. Nothing that depends on the answer is built before that.
- **Keep:** the upgrade path of every existing PostgreSQL site, released migrations, and a tested way to move SQLite and D1 sites to PostgreSQL. Migration tools may keep SQLite as an isolated dependency.
- **Not part of this:** JSONB, UUID or timestamp redesigns, product or frontend rewrites, a bundled PostgreSQL installer.
- PRs go into `integrate/backend-modernization`. Merging into `main`, releasing and deploying still need the owner.

Reopen if existing data cannot be moved safely, or a supported PostgreSQL version would have to be dropped.

## 2026-12-23 — Generated types now, Kysely decided in 2.5, no Drizzle

The owner approved alternative D of the [database evaluation](../research/database-architecture-evaluation.md) as the immediate direction, not necessarily as the final architecture: keep the SQL, adapters and migration system, and add row types generated from `src/schema.sql`. Do not adopt Drizzle or replace the migration system. Whether to add Kysely as a compile-only query builder is decided by the owner in step 2.5, with compile-time SQL safety and long-term developer experience weighted significantly because AI agents write most of the code. The prototypes stay on `cyljacky02/refactor/backend-modernization-phase-2`, which must not be deleted. Reopen Drizzle only under the conditions in section 8 of the evaluation.

## 2026-12-23 — Merge the modernization into main after Phases 1 and 2

This replaces the timing in "Backend modernization collects on its own branch" below. `integrate/backend-modernization` goes into `main` when Phases 1 and 2 are complete and the database architecture and conventions for new code are settled. Existing SQL does not have to be converted first. The remaining modules then move step by step alongside product work. The final merge into `main` still needs the owner. Reopen if 2.5 changes the architecture in a way that needs more work first.

## 2026-12-23 — Backend modernization collects on its own branch

The owner chose to merge every backend modernization PR into `integrate/backend-modernization` and merge that branch into `main` once, when the whole modernization is done. Agents may merge backend modernization PRs into it after review and checks. Merge `main` into it regularly so the final merge stays small. The final merge into `main` still needs the owner. Reopen if part of the work has to ship earlier.

## 2026-12-23 — Record flaky tests, do not rerun CI for them

When the only failures in a CI run are tests that passed on the automatic retry and are unrelated to the change, record them in #44 and continue. Do not rerun CI or wait for it. A test that fails twice, or a failure the change could have caused, still has to be investigated before merging. This covers development branches; release tags still need a passing CI run because `release.yml` requires it. Reopen if a recorded test turns out to hide a product defect.

## 2026-12-23 — Minimal, justified dependencies instead of zero

The owner accepted `hono` and `zod` as required packages and replaced the zero-dependency rule with "minimal, justified dependencies": prefer native platform capabilities, and introduce a well-maintained library when it meaningfully improves maintainability, correctness, security or developer productivity. This covers the server and the web UI. Scripts downloaded to members' computers (`public/*.mjs`, `packages/aigile-launcher`) still use Node built-ins only, because nothing installs packages there. The working rules are in `CONTRIBUTING.md`. Reopen if a required package stops being maintained or cannot run on both Node and Workers.

## 2026-12-23 — Merge #40 and release 2.1.0

The owner asked to merge #40 into main and publish the stable release. Company sign-in has not been tested against Microsoft Active Directory, and `ACCESS_SHADOW=1` has not run for a week on a live site; the release notes state the first as a known limit. Reopen if either check fails. The content-bound skill delivery design (#43) is not part of this release and is still undecided.

## 2026-12-22 — Ship admin inheritance in 2.1.0-rc.1

The owner chose to hold the RC until workspace and platform admins can open private projects. This replaces the earlier plan to compare on live traffic for a week first; allow and deny tests and the random comparison gate it instead. Reopen if `ACCESS_SHADOW=1` reports `policy` differences.

## 2026-12-22 — Admin inheritance, RC from a branch, and PostgreSQL deferred

- Adopt strict inheritance: platform admin includes workspace admin, which includes project admin, with content access. An admin's AI agents never inherit it. Admins are not added to member lists, mentions or notifications by having access. Direct messages stay private.
- A private project only hides itself from ordinary members, who cannot see it or ask to join. It does not restrict admins, and admin entry needs no separate audit record.
- Publish `-rc.N` tags from a reviewed branch before merging. Stable tags still require main.
- SQLite on a single host is the primary deployment. Defer PostgreSQL and multi-instance permission fixes. Reopen before anyone runs a PostgreSQL or multi-instance site in production.

## 2026-12-22 — Access grants, phase 2

The owner approved starting phase 2 of `docs/access-architecture.md`: project existing membership into `access_grants` and compare old and new decisions without changing access. The owner's intended role model is strict inheritance: platform admins hold every workspace admin right, and workspace admins hold every project admin right, including access to private projects. This does not yet authorize switching reads or enabling inheritance. Reopen if shadow comparison on live traffic reports `policy` differences.

## 2026-12-18 — Release the lazy shell without #37

The owner approved merging #38 and publishing the performance update independently. Keep #37 in draft: the ChatGPT plugin and AI Secretary are optional, not part of the current product release. Preserve the compatibility branch. Reconsider adoption only when the owner explicitly reopens it.

## 2026-12-18 — Lazy shell before plugin integration

Validate the lazy shell against product main first, then check the ChatGPT plugin and secretary work in #37 against that integration. Revisit the order if compatibility or performance checks fail. This decision does not select releases or authorize merging to main.

## 2026-12-18 — Product main and independent releases

Use the public fork's protected `main` for product development and releases. Branch `feat/*` and `fix/*` from it. Merge upstream history through reviewed `sync/*` PRs. Start optional, general-purpose contributions from `upstream/main` on `upstream/*`. Upstream approval is independent of our releases.

Fetch upstream with `git fetch --no-tags upstream main`. Publish individual version tags from tested main commits. Keep `ghcr.io/cyljacky02/aigile-oss-alansid` stable across the planned repository rename. Preserve historical tags and releases. Revisit the branch model if parallel supported release lines become necessary, and the package path only with a migration plan for installed clients.
