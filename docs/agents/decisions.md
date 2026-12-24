# Fork maintenance decisions

## 2026-12-24 — Local tests during development, CI only before main

The owner chose a full local `npm test` as the check during development. Full CI takes 20 to 30 minutes and has flaky tests, so it runs only for pull requests into `main`, before a release, and by hand.

- Feature work and merges into `integrate/*` need a passing local `npm test` on the final commit. Do not start or wait for CI there unless the owner asks.
- Open a pull request into `main` only when the work is ready to merge. `main` stays protected, so full CI must pass; fix what it finds then.
- When a test fails, run it alone and check whether the change touches it before treating it as your own defect. Report flaky tests by name.

Windows and PostgreSQL problems can now surface late, at the pull request into `main`. Reopen if that happens often.

## 2026-12-24 — Skip the Intel macOS CI job

The owner asked to skip `test (macos-15-intel)`. GitHub did not assign a runner for it on #61, so it failed without running a step. The name stays as a skipped job because main requires it. This applies to every CI run, including the one before a release, so nothing is tested on macOS. Reopen if a macOS-only defect is reported or a reliable macOS runner is available.

Later the same day the owner approved removing `test (macos-15-intel)` from the required checks on main, so the skipped job is no longer needed there and can be dropped. Before the skip, `messages-regression.spec.ts:186` failed twice on that runner in one run of #74, without a known cause.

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
