// Greenfield native SQL: $1 parameters, one interface for the pool and for a transaction
import type { Tables } from "../../../../src/db-tables.ts";
import type { Connection, Guarded } from "../base.ts";

export type Row<
  Table extends keyof Tables,
  Column extends keyof Tables[Table] = keyof Tables[Table],
> = Pick<Tables[Table], Column>;

export interface Queries {
  get<Result>(sql: string, ...args: unknown[]): Promise<Result | null>;
  all<Result>(sql: string, ...args: unknown[]): Promise<Result[]>;
  run(sql: string, ...args: unknown[]): Promise<number>;
}
export interface Db extends Queries {
  transaction<Result>(work: (db: Queries) => Promise<Result>): Promise<Result>;
}

const queries = (
  send: (sql: string, args: unknown[]) => ReturnType<Connection["query"]>,
): Queries => ({
  get: async (sql, ...args) => (await send(sql, args)).rows[0] ?? null,
  all: async (sql, ...args) => (await send(sql, args)).rows,
  run: async (sql, ...args) => (await send(sql, args)).rowCount ?? 0,
});

export function open(guarded: Guarded): Db {
  const transaction = async <Result>(
    work: (db: Queries) => Promise<Result>,
  ) => {
    const [result] = await guarded.batch([
      (connection) => work(queries((sql, args) => connection.query(sql, args))),
    ]);
    return result as Result;
  };
  const writes = /^\s*(INSERT|UPDATE|DELETE)|\bRETURNING\b/i;
  return {
    ...queries((sql, args) =>
      writes.test(sql)
        ? transaction((db) => db.all(sql, ...args)).then((rows) => ({
            rows: rows as never[],
            rowCount: rows.length,
          }))
        : guarded.pool.query(sql, args),
    ),
    run: (sql, ...args) => transaction((db) => db.run(sql, ...args)),
    transaction,
  };
}
