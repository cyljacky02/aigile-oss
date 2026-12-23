# Style: SQL text with generated row types

- Write SQL as text and call `db.get<Row<"table", "column" | …>>(sql, …args)`, `db.all<…>`, `db.run(sql, …args)` or `db.batch([[sql, [args]], …])`. `Row` and `Joined` are in `src/api.ts`; the row types come from `src/db-tables.ts`.
- `db.batch` is one transaction and returns how many rows each statement changed. Use `RETURNING` with `db.get` or `db.all` to read back a write.
- A list goes into one parameter: `column IN (SELECT value FROM json_each(?))` with `JSON.stringify(list)`.
- Examples: `src/join.ts`, `src/recovery.ts`, `src/audit-log.ts`.
- Import from `"../../../../src/api.ts"`.
