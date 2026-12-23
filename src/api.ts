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

/** SQLite、D1、Postgres 共用的資料庫介面（只列 TypeScript 模組用到的） */
export interface Db {
  all<Row>(sql: string, ...args: unknown[]): Promise<Row[]>;
}

/** 通過 guard 的操作者：已驗證身分，並選好工作區 */
export interface Viewer {
  id: string;
  kind: "human" | "ai";
}

/** 這次請求的範圍，原樣傳給 core.js 的權限函式 */
export interface RequestScope {
  mark(stage: string): void;
}

export interface ApiEnv {
  Variables: { me: Viewer; ctx: RequestScope };
}

/** 查詢參數，重複的取第一個。不用 Hono 的 c.req.query()：壞掉的 % 編碼（例如 %FF）結果跟其他 API 不同 */
export const queryOf = (c: Context): Record<string, string> =>
  Object.fromEntries([...new URL(c.req.url).searchParams].reverse());
