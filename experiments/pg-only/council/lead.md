# Lead's own answer, written before reading the other reports

**Choice: 1, native SQL.** Confidence 0.8.

| Part | Choice |
| --- | --- |
| Schema ownership | `src/schema.sql`, native PostgreSQL |
| Query execution | `pg` through the existing adapter and guards, SQL text |
| Type generation | `src/db-tables.ts` from the PostgreSQL catalog (exists) |
| Migration generation | Hand-written SQL, checked by comparing fresh and upgraded catalogs and rows (exists) |
| Migration execution | The existing runner |

Plus the checker with arguments (A2, about 205 lines), as a development tool.

**What decides it**

- Migration execution is priority 1. Only the existing runner passes every scenario without new code, and every Drizzle option keeps it or rebuilds it.
- Drizzle retires no handwritten code. The raw SQL stays for years, and nothing in Drizzle checks it. A Drizzle option therefore needs the same checker and adds a library, a second way to write queries and a new way around the guards.
- The checker covers old and new code at once. With the contract tests, 13 of 801 mistakes are missed by both, against 58 without it.

**Strongest argument against it:** we own a tool that only we maintain, and a compiler gives feedback while typing. Drizzle's 97% in new code costs us nothing to maintain.

**What would change my mind:** the checker needing regular exceptions; a plan to rewrite most of the raw SQL soon; Drizzle 1.0 final with collations, triggers and a downgrade check.
