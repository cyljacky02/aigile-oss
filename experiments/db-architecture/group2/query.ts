// Alternative B as it would look in src/: Kysely builds the SQLite text, the existing adapters run it.
import { DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, sql, type Compilable, type Expression, type Generated } from "kysely";
import type { Db, Statement } from "../../../src/api.ts";
import type { Tables } from "../../../src/db-tables.ts";
import type { Optional } from "../shared/tables.ts";

export type Database = {
  [T in keyof Tables]: { [C in keyof Tables[T]]: C extends Optional[T] ? Generated<Tables[T][C]> : Tables[T][C] };
};
export const q = new Kysely<Database>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});
export const compile = (query: Compilable): Statement => {
  const { sql: text, parameters } = query.compile();
  return [text, [...parameters]];
};
/** column IN (a list of any length): one parameter, because D1 allows 100 per query */
export const inList = <T>(column: Expression<T>, list: NonNullable<T>[]) =>
  sql<boolean>`${column} in (select value from json_each(${JSON.stringify(list)}))`;

export const runner = (db: Db) => ({
  all: <Row>(query: Compilable<Row>) => { const [text, args] = compile(query); return db.all<Row>(text, ...args); },
  first: <Row>(query: Compilable<Row>) => { const [text, args] = compile(query); return db.get<Row>(text, ...args); },
  run: (query: Compilable) => { const [text, args] = compile(query); return db.run(text, ...args); },
});
