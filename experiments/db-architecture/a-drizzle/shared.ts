// Alternative A, the parts that do not depend on a driver.
import { sql, type SQL } from "drizzle-orm";
import type { Statement } from "../shared/contract.ts";
import type { Built, Orm, Wiring } from "./queries.ts";

export type Build = (orm: Orm) => (Built | SQL)[];
export const toStatement = (query: Built): Statement => { const { sql: text, params } = query.toSQL(); return [text, params]; };
export const jsonList: Wiring["inList"] = (column, list) => sql`${column} in (select value from json_each(${JSON.stringify(list)}))`;
export const arrayList: Wiring["inList"] = (column, list) => sql`${column} = any(${sql.param(list)})`;
