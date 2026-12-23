# Style: Kysely builds the SQL, our adapters run it

- Import `q`, `compile`, `inList`, `runner` from `"../../group2/query.ts"`, `sql` and types from `"kysely"` (0.29), and `Db` from `"../../../../src/api.ts"`.
- `const { all, first, run } = runner(db)`: `all(query)` returns typed rows, `first(query)` a row or `null`, `run(query)` `{ changes }`. For a transaction use `db.batch([compile(query), …])`, which returns how many rows each statement changed.
- `q` only builds SQLite text. Never call `.execute()`. Use `.returning(…)` with `first` or `all` to read back a write.
- A list goes into one parameter: `.where((eb) => inList(eb.ref("column"), list))`.
- Use the `sql` template only when the builder cannot express something.
- Examples: `experiments/db-architecture/group2/join.ts`, `group2/recovery.ts`, `group2/human-intros.ts`.
