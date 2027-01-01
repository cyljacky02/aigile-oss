// 還原鎖（restore-write-guard.ts）和次工作區保護（node/workspace-write.ts）共用：讓每一種寫入都經過同一個 batch。
// 用 RETURNING 拿回資料的寫入走的是 get／all，看 SQL 就認得出來，呼叫的地方不用另外處理。
import type { Statement } from "./api.ts";

type Sql = Statement[0];
/** pg 原本的結果裡用到的部分 */
export interface QueryResult {
  rows: Record<string, unknown>[];
  /** BEGIN、SET 這類沒有列數 */
  rowCount: number | null;
}
export interface BatchOptions {
  /** 同時拿還原鎖：shared 是一般寫入，exclusive 是還原和啟用 */
  restoreLock?: "shared" | "exclusive";
  /** 回傳每句 RETURNING 的資料列，不回改了幾列 */
  rows?: boolean;
  /** 回傳 pg 原本的結果 */
  raw?: boolean;
}
/** Result：每一句回傳什麼，由呼叫的地方照 options 寫，預設是改了幾列 */
export type Batch = <Result = number>(
  statements: Statement[],
  options?: BatchOptions,
) => Promise<Result[]>;
/** 直接寫 SQL 文字：參數用 ?，陣列直接傳（= ANY(?)）。只有這一層和測試用，功能都用 Drizzle */
export interface TextDatabase {
  get<Row>(sql: string, ...args: unknown[]): Promise<Row | null>;
  all<Row>(sql: string, ...args: unknown[]): Promise<Row[]>;
  run(sql: Sql, ...args: unknown[]): Promise<{ changes: number }>;
}
/** 資料庫介面的全部；一般的模組只用 api.ts 的 Db */
export interface Database extends TextDatabase {
  batch: Batch;
  /** Drizzle 用 */
  query(config: Sql, values?: unknown[]): Promise<QueryResult>;
}

const RETURNING = /\bRETURNING\b/i;
/** Drizzle 的寫入走 query，不會到 get／all，所以只看文字 */
export const returnsRows = (sql: Sql) =>
  typeof sql === "string" && RETURNING.test(sql);
const READ =
  /^\s*(?:SELECT|WITH)\b(?![\s\S]*\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b)/i;
/** 認不出來的都當成寫入 */
export const onlyReads = (sql: Sql) =>
  READ.test(typeof sql === "string" ? sql : sql.text);

/** batch(statements, options) 是加了檢查的版本；一般的讀取照舊直接走 db */
export const guardedWrites = (db: Database, batch: Batch): Database => ({
  batch,
  async query(config, values = []) {
    if (onlyReads(config)) return db.query(config, values);
    return (await batch<QueryResult>([[config, values]], { raw: true }))[0];
  },
  async run(sql, ...args) {
    return { changes: Number((await batch([[sql, args]]))[0]) };
  },
  async all<Row>(sql: string, ...args: unknown[]) {
    if (!returnsRows(sql)) return db.all<Row>(sql, ...args);
    return (await batch<Row[]>([[sql, args]], { rows: true }))[0];
  },
  async get<Row>(sql: string, ...args: unknown[]) {
    if (!returnsRows(sql)) return db.get<Row>(sql, ...args);
    return (await batch<Row[]>([[sql, args]], { rows: true }))[0][0] ?? null;
  },
});
