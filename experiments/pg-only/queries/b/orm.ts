// Everything option B adds to run Drizzle through the adapter that already carries the restore lock and the workspace fence.
import { getTableColumns, is, SQL, type Query } from "drizzle-orm";
import {
  PgDialect,
  type PgDatabase,
  type PgQueryResultHKT,
  type PgTable,
} from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { Statement } from "../../../../src/api.ts";

/** The same type for the pg-proxy driver and for node-postgres */
export type Orm = PgDatabase<PgQueryResultHKT, Record<string, never>>;

/** rows(text, values) returns each row as an array, in the order of the SELECT or RETURNING list */
export const ormOver = (
  rows: (text: string, values: unknown[]) => Promise<unknown[][]>,
) =>
  drizzle(async (text, values) => ({
    rows: await rows(text, values),
  })) as unknown as Orm;

/** One statement for db.batch, next to statements that are still written as text */
export function statement(query: { toSQL(): Query } | SQL): Statement {
  const { sql, params } = is(query, SQL)
    ? new PgDialect().sqlToQuery(query)
    : query.toSQL();
  return [sql, params];
}

/** Every column except the hidden rowid */
export function columnsOf<Table extends PgTable>(table: Table) {
  const { rowid: _, ...columns } = getTableColumns(
    table,
  ) as Table["_"]["columns"];
  return columns as Omit<Table["_"]["columns"], "rowid">;
}
