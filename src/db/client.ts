// Drizzle 的查詢入口。所有語句都經過 src/db-pg.js 的 query：跟請求在同一個交易裡，也一樣受還原鎖和工作區保護。
import { sql, type Column, type GetColumnData } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";

// transaction 不開放：請求本身就是交易（src/request-transaction.js），Drizzle 自己的 BEGIN／COMMIT 會提早提交它
const METHODS = [
  "select",
  "selectDistinct",
  "selectDistinctOn",
  "insert",
  "update",
  "delete",
  "execute",
  "$count",
  "$with",
  "with",
] as const;
export type Orm = Pick<NodePgDatabase, (typeof METHODS)[number]>;

/** db：core.js 加過保護的資料庫介面，不是連線池 */
export function openOrm(db: { query: unknown }): Orm {
  const orm = drizzle({ client: db as never });
  return Object.fromEntries(
    METHODS.map((name) => [name, (orm[name] as () => unknown).bind(orm)]),
  ) as unknown as Orm;
}

/** Drizzle 會把資料庫的錯誤包一層，錯誤代碼（例如 23505）在裡面那個 */
export const databaseError = (error: unknown) =>
  error instanceof DrizzleQueryError && error.cause ? error.cause : error;

/** 欄位的值在清單裡。inArray 每個值用一個參數，上限 65,535 個，清單會變長的都用這個：整份只算一個參數 */
export const anyOf = <Of extends Column>(
  column: Of,
  values: GetColumnData<Of, "raw">[],
) => sql<boolean>`${column} = ANY(${sql.param(values)})`;

/** 還沒搬的模組組好的 SQL 條件（參數用 ?）放進 Drizzle 查詢。全部搬完就刪 */
export function fromText(text: string, args: unknown[]) {
  const [first, ...rest] = text.split("?");
  return sql.join([
    sql.raw(first),
    ...rest.flatMap((part, i) => [sql.param(args[i]), sql.raw(part)]),
  ]);
}
