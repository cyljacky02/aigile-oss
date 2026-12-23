// Alternative C: Drizzle with the SQLite schema only. It writes SQLite SQL, and the existing adapters
// (with sql-pg.js for PostgreSQL) run it, the same as every other query in the product.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as tables from "../a-drizzle/schema.sqlite.ts";
import type { Built, Orm, Wiring } from "../a-drizzle/queries.ts";
import type { Exec, Statement } from "../shared/contract.ts";

export function wire(exec: Exec): Wiring {
  const orm = drizzle({
    all: async (text: string, params: unknown[]) => exec.values([text, params]) as Promise<unknown[][]>,
    get: async (text: string, params: unknown[]) => (await exec.values([text, params]))[0],
    run: async (text: string, params: unknown[]) => (await exec.write([[text, params]]))[0],
  }) as Orm;
  const statement = (query: Built): Statement => {
    const { sql: text, params } = query.toSQL();
    // Drizzle's SQLite dialect writes ON CONFLICT ("table"."column"), which PostgreSQL rejects: one more rule for the translator
    return [text.replace(/\bon conflict \((.*?)\) do/, (all, target: string) => all.replace(target, target.replace(/"\w+"\.("\w+")/g, "$1"))), params];
  };
  return {
    orm,
    tables,
    statement,
    inList: (column, list) => sql`${column} in (select value from json_each(${JSON.stringify(list)}))`,
    write: async (build) => exec.write(build(orm).map(statement)),
  };
}
