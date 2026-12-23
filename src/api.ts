// TypeScript 後端模組共用的型別與錯誤。模組寫法照 audit-log.ts，規則見 CONTRIBUTING.md「後端程式」
import type { Context } from "hono";

export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message?: string,
    extra: Record<string, unknown> = {},
  ) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
export const invalid = (message: string) =>
  new ApiError(400, "INVALID_REQUEST", message);

/** SQLite、D1、Postgres 共用的資料庫介面。batch 是一個交易，回傳每句改了幾列 */
export interface Db {
  get<Row>(sql: string, ...args: unknown[]): Promise<Row | null>;
  all<Row>(sql: string, ...args: unknown[]): Promise<Row[]>;
  run(sql: string, ...args: unknown[]): Promise<{ changes: number }>;
  batch(statements: [sql: string, args: unknown[]][]): Promise<number[]>;
}

/** 成員。只列 TypeScript 模組用到的欄位 */
export interface Person {
  id: string;
  name: string;
  kind: "human" | "ai" | "system";
  owner_id: string | null;
}

/** 通過 guard 的操作者：已驗證身分，並選好工作區 */
export interface Viewer extends Person {
  /** 用裝置登入才有；用登入碼或 AI Token 的是 null */
  deviceId: string | null;
}

/** 這次請求的範圍，原樣傳給 core.js 的權限函式 */
export interface RequestScope {
  mark(stage: string): void;
}

/** core.js 的 readJson：空的內容是 {}，太大或不是 JSON 會丟 ApiError */
export type ReadJson = (req: Request) => Promise<Record<string, unknown>>;

export interface ApiEnv {
  Variables: { me: Viewer; ctx: RequestScope };
}

/** 查詢參數，重複的取第一個。不用 Hono 的 c.req.query()：壞掉的 % 編碼（例如 %FF）結果跟其他 API 不同 */
export const queryOf = (c: Context): Record<string, string> =>
  Object.fromEntries([...new URL(c.req.url).searchParams].reverse());
