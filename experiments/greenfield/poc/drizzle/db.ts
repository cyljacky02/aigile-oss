// Greenfield Drizzle: the node-postgres driver on the guarded connections
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import type { Connection, Guarded } from "../base.ts";

// Drizzle reads the global parsers of pg. Without this, sql<number>`…` returns "7" instead of 7
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1700, Number);

const over = (client: Connection) => drizzle({ client: client as never });
export type Queries = Pick<
  ReturnType<typeof over>,
  "select" | "selectDistinct" | "insert" | "update" | "delete" | "$count"
>;
export interface Db extends Queries {
  transaction<Result>(work: (db: Queries) => Promise<Result>): Promise<Result>;
}

export function open(guarded: Guarded): Db {
  const reads = /^\s*\(*select\b/i;
  const orm = over({
    async query(config, values) {
      if (reads.test((config as { text: string }).text))
        return guarded.pool.query(config, values);
      const [result] = await guarded.batch([
        (connection) => connection.query(config, values),
      ]);
      return result as Awaited<ReturnType<Connection["query"]>>;
    },
  });
  return Object.assign(orm, {
    async transaction<Result>(work: (db: Queries) => Promise<Result>) {
      const [result] = await guarded.batch([
        (connection) => work(over(connection)),
      ]);
      return result as Result;
    },
  }) as unknown as Db;
}

/** Every column except the hidden rowid */
export function columnsOf<Table extends PgTable>(table: Table) {
  return getTableColumns(table);
}
