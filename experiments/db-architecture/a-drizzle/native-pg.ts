// Alternative A on PostgreSQL (node-postgres, also behind Hyperdrive).
import { sql } from "drizzle-orm";
import { drizzle as pgDrizzle } from "drizzle-orm/node-postgres";
import * as pgTables from "./schema.pg.ts";
import type * as sqliteTables from "./schema.sqlite.ts";
import type { Orm } from "./queries.ts";
import { arrayList, toStatement, type Build } from "./shared.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function openPg(pool: any) {
  const orm = pgDrizzle({ client: pool }) as unknown as Orm; // the PostgreSQL builder is a different type; this cast gives up its checks
  const write = async (build: Build, locked = false) =>
    (orm as any).transaction(async (tx: any) => {
      if (locked) await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(764138, hashtext(current_schema()))`);
      const out = [];
      for (const query of build(tx)) {
        const r = "toSQL" in query ? await query : await tx.execute(query);
        out.push(Array.isArray(r) ? { changes: r.length, rows: r } : { changes: (r as any).rowCount ?? 0, rows: [] });
      }
      return out;
    }, locked ? { isolationLevel: "read committed" } : undefined);
  return { orm, tables: pgTables as unknown as typeof sqliteTables, inList: arrayList, statement: toStatement, write };
}
