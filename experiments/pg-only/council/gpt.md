# Independent review

## Recommendation

Choose **native SQL (option 1)** now.

| Concern | Recommendation |
|---|---|
| Schema ownership | Keep `src/schema.sql` as the one authoritative PostgreSQL schema. Generate row types from the live PostgreSQL catalog. |
| Query execution | Keep `pg`, parameterized SQL, and the existing small database adapter. Do not rewrite the 1,700 existing statements merely to obtain ORM syntax. |
| Type generation | Keep the catalog generator. It matched PostgreSQL 16, 17, and 18 in the supplied results (apart from the documented exceptions). |
| Migration generation | Continue producing reviewed SQL migration files. Drizzle Kit may be run as a non-authoritative draft/diff generator, but its output must not be trusted or become a second source of truth. |
| Migration execution | Keep the existing migration runner, including its lock, baseline/version checks, downgrade refusal, transaction behavior, and history. |

This is the least risky architecture for the highest-priority requirement (safe upgrades), and it preserves retained functionality while SQLite is being retired. It also avoids paying for Drizzle's schema, snapshots, and custom migrator safeguards without actually retiring the existing runner.

## Evidence checked

I independently re-read the experiment data and used Node to recompute the key counts rather than relying only on the brief. In `curve.json`, the full native checker (A4) caught 435/436 injected mistakes in the ported modules and 378/378 in three unseen modules; it ran in 6.1 seconds. The same file shows why this is not just “types”: A1 catches 210/378 unseen mistakes, while A4 catches all of them. I also counted `migrations.json`: native A passed all 21 migration scenarios on each of PostgreSQL 16, 17, and 18. Hybrid's sole failure in the comparable list is the deliberately unsafe generated NOT NULL migration when existing rows contain NULLs; adding the required backfill makes that scenario pass.

Other supplied measurements support the choice: query behavior and plans were effectively equal, while Drizzle added roughly 0.04–0.7 ms in the latency samples. Drizzle's migration path failed baseline, concurrent-start, downgrade/version-fence, and history scenarios unless custom code was added. Its generated SQL also hard-coded `public` in one path, and rename generation is interactive/unsafe without a terminal.

## Checker choice

Own **A4/full checking** in CI, despite its 515 lines. The extra result-column, NULLability, and required-column checks catch materially more defects (especially in unseen modules), and raw SQL will remain for years. Run it against every SQL text that can be extracted; fail on new checker errors; maintain a small, explicit allowlist for known dynamic fragments (the current run reports two existing problems and many intentionally uncheckable fragments). This is a better trade than leaving old and new raw SQL unprotected. It is not a proof of correctness: contract tests and review remain necessary.

## Strongest counterargument

Drizzle gives new TypeScript code substantially better local feedback: 97% of the injected mistakes were caught by its compiler, versus 5% with types alone. It could be easier for AI agents and could eventually remove the checker and much handwritten adapter code. My recommendation would change if a full-repository migration demonstrated that raw SQL was nearly gone, Drizzle's migrator passed the real upgrade matrix without bespoke safety code, and schema features (triggers, functions, collation, renames, data backfills) had a reproducible reviewed workflow.

## Missing or unfair evidence

The mutation corpus is synthetic and concentrated in four ported modules; it may not represent production semantic errors. The checker still leaves dynamic SQL unverified and requires a PostgreSQL server. The historical “only two wrong-SQL groups” result is subject to survival and reporting bias. Performance is Docker-on-one-Mac noise, not production or pooler behavior. The experiments do not cover a complete Drizzle conversion, managed PostgreSQL, PgBouncer, or recovery from operator-edited migrations. Drizzle's 97% figure applies to new ORM code, not the existing raw SQL, so it should not be compared as if it protects the whole repository.

**Confidence: 0.84**
