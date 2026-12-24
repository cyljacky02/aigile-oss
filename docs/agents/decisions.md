# Fork maintenance decisions

## 2026-12-24 — One backend modernization: TypeScript, Hono, Zod and Drizzle

The owner widened the modernization to the whole backend and fixed the target: Node.js, strict TypeScript, Hono, Zod, Drizzle ORM first with parameterized raw SQL where it is needed (option D of the [evaluation](../research/greenfield-data-layer.md)), a Drizzle schema as the source of truth, Drizzle Kit to generate migrations, and a minimal runner of our own to execute them. PostgreSQL 17 is the minimum and 18 is recommended. The SQL checker proposed in PR #56 is not built. Everything is converted in one initiative with one coordinated release, in many PRs.

- **Replaces:** "ORM or query builder … open" and "older supported versions are not dropped" in "PostgreSQL only, Node.js only" (2026-12-23), and "Existing SQL does not have to be converted first" in "Merge the modernization into main after Phases 1 and 2" (2026-12-23).
- **Authorized now:** audit, design, local experiments, an end-to-end PoC, a revised ADR and a roadmap. Until the owner approves the architecture and the roadmap: do not merge PRs, change the production backend, mark the ADR as accepted, migrate live databases, create paid resources or do anything irreversible to data.
- **No paid services**, cloud accounts or provider-specific tests. PgBouncer support is optional.

The owner also accepted the recommended answers to the open questions in [#62](https://github.com/cyljacky02/aigile-oss/issues/62):

- **Node.js 24** is the minimum version of the modernized server, so Node strips the types without our loader.
- **"Less code"** is judged by lines after the same formatting and by the number of custom components, not by raw lines.
- **One coordinated release.** `main` is merged into the integration branch every week.
- **Performance limits**, on the same machine and data: median latency at most 110% of today, p95, startup time and memory at most 120%.

Reopen if a serious technical limit is shown with evidence that can be reproduced.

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
