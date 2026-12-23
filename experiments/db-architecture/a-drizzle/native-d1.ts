// Alternative A on Cloudflare D1.
import type { SQL } from "drizzle-orm";
import { drizzle as d1Drizzle } from "drizzle-orm/d1";
import * as sqliteTables from "./schema.sqlite.ts";
import type { Orm } from "./queries.ts";
import { jsonList, toStatement, type Build } from "./shared.ts";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function openD1(d1: any) {
  const orm = d1Drizzle(d1);
  const write = async (build: Build) =>
    (await orm.batch(build(orm).map((query) => ("toSQL" in query ? query : orm.run(query as SQL))) as any)).map((r: any) => (Array.isArray(r) ? { changes: r.length, rows: r } : { changes: r.meta.changes, rows: [] }));
  return { orm: orm as Orm, tables: sqliteTables, inList: jsonList, statement: toStatement, write };
}
