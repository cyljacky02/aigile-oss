// Alternative A on node:sqlite. Drizzle's driver needs Node 22.16 (setReturnArrays).
import type { SQL } from "drizzle-orm";
import { drizzle as nodeSqlite } from "drizzle-orm/node-sqlite";
import * as sqliteTables from "./schema.sqlite.ts";
import type { Orm } from "./queries.ts";
import { jsonList, toStatement, type Build } from "./shared.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function openNodeSqlite(sqlite: any) {
  const orm = nodeSqlite({ client: sqlite });
  const write = async (build: Build) =>
    orm.transaction((tx) =>
      build(tx as unknown as Orm).map((query) => {
        // .run() and .all() work immediately here. await or .execute() would run after COMMIT, outside the transaction
        if ("toSQL" in query && / returning /.test(query.toSQL().sql)) { const rows = (query as any).all(); return { changes: rows.length, rows }; }
        return { changes: Number(("toSQL" in query ? (query as any).run() : tx.run(query)).changes), rows: [] };
      }),
    );
  return { orm: orm as Orm, tables: sqliteTables, inList: jsonList, statement: toStatement, write };
}
