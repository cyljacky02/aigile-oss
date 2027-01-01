// Drizzle 的查詢入口。所有語句都經過 src/node/db-pg.ts 的 query：跟請求在同一個交易裡，也一樣受還原鎖和工作區保護。
import {
  sql,
  type Column,
  type GetColumnData,
  type InferInsertModel,
  type SQL,
} from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Statement } from "../api.ts";

// transaction 不開放：請求本身就是交易（src/request-transaction.ts），Drizzle 自己的 BEGIN／COMMIT 會提早提交它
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
  // 錯誤訊息會進日誌：只寫是哪一句，不寫值（訊息內容、密碼雜湊…）
  const orm = drizzle({ client: db as never, paramsInErrors: false });
  return Object.fromEntries(
    METHODS.map((name) => [name, (orm[name] as () => unknown).bind(orm)]),
  ) as unknown as Orm;
}

/** Drizzle 會把資料庫的錯誤包一層，錯誤代碼（例如 23505）在裡面那個 */
export const databaseError = (error: unknown) =>
  error instanceof DrizzleQueryError && error.cause ? error.cause : error;

/** 寫進日誌的原因：資料庫真正的錯誤，不是包在外面的那句 SQL */
export const failureOf = (error: unknown) =>
  (databaseError(error) as Error).message;

/** 欄位的值在清單裡。inArray 每個值用一個參數，上限 65,535 個，清單會變長的都用這個：整份只算一個參數 */
export const anyOf = <Of extends Column>(
  column: Of,
  values: GetColumnData<Of, "raw">[],
) => sql<boolean>`${column} = ANY(${sql.param(values)})`;

/** 放進 db.batch 用：幾句要一起成功或一起不算，而且可能不在請求的交易裡（讀卡片時流程順便發的通知） */
export function asStatement(query: {
  toSQL(): { sql: string; params: unknown[] };
}): Statement {
  const { sql: text, params } = query.toSQL();
  return [{ text }, params];
}

/** 同上，給表名、欄位要到執行時才知道的 sql`…` */
export const asRawStatement = (orm: Orm, query: SQL) =>
  asStatement({ toSQL: () => orm.execute(query).getQuery() });

/** 條件成立才新增這一列：同一批裡，前一句真的存了，後面的紀錄才寫 */
export const insertIf = <Into extends PgTable>(
  orm: Orm,
  table: Into,
  values: InferInsertModel<Into>,
  condition: SQL | undefined,
) =>
  orm.insert(table).select(
    orm
      .select(
        Object.fromEntries(
          Object.entries<unknown>(values).map(([name, value]) => [
            name,
            sql`${value}`.as(name),
          ]),
        ),
      )
      .from(sql`(select 1) as one_row`)
      .where(condition) as never,
  );

/** 還沒搬到 Drizzle 的模組給的條件：文字用 ? 放參數 */
export function textCondition(text: string, args: unknown[]): SQL {
  const parts = text.split("?");
  return sql.join(
    parts.flatMap((part, i) =>
      i < args.length ? [sql.raw(part), sql.param(args[i])] : [sql.raw(part)],
    ),
  );
}
