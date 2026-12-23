# Council result

Panel: GPT-6.2 (`gpt.md`), Claude Opus 5.5 (`claude.md`), and the lead (`lead.md`, written before reading them). Agreement is not evidence; the points below rest on the experiments.

## Decided (recommendation to the owner)

- **Native SQL, the existing runner, `schema.sql` as the only schema.** All three, confidence 0.75 to 0.84. Deciding evidence: Drizzle retires no code of ours (`results/infrastructure.json`), its migrator fails the baseline, downgrade, concurrency and history scenarios without our own code (`results/migrations.txt`, and Claude read the source), and nothing in Drizzle checks the 1,700 existing SQL texts.
- **Checker variant A3, 242 lines.** The lead proposed A2 (205), Claude A3, GPT A4 (515). A3 adds 37 lines to A2 and finds every column missing from a SELECT (35 of 35, A2 finds none). That mistake gives `undefined` without an error. A4 adds 273 lines for `NULL` into `NOT NULL` and required `INSERT` columns. Those fail loudly, and the tests catch them: A4 lowers what both miss from 8 to 6 of 801.

## Escalated

The whole choice is the owner's, because it decides who owns the schema and whether an ORM comes in. It is in the ADR.

## Dissent and unknowns

- GPT prefers the full checker because raw SQL stays for years.
- Both note that Drizzle gives errors while typing, for free, in a library agents know. The checker runs in `server:check` and CI.
- Claude: the wrong-type mistakes are too easy to catch, and types are weaker in JavaScript, so 97% for either side is optimistic. TypeScript 7 may change the compiler API that the checker uses.
- Not tested by anyone: managed PostgreSQL, PgBouncer, a fully converted code base.

## Experiments run by the panel

- GPT recounted the curve and all 21 migration scenarios from the raw results.
- Claude ran A1 and A2 on a copy of the native code with six mistakes of its own. Three were caught by both or by A2, two logic mistakes were missed as expected, and one was not a mistake.
