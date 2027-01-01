// TypeScript 後端模組共用的型別與錯誤。模組寫法照 audit-log.ts，規則見 CONTRIBUTING.md「後端程式」
import type { Context } from "hono";
import type { participants } from "./db/schema.ts";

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

/** 幾句要一起成功或一起不算時用。是一個交易，回傳每句改了幾列；單獨一句直接用 Drizzle */
export interface Db {
  batch(statements: Statement[]): Promise<number[]>;
}

/** 成員 */
export interface Person extends Omit<typeof participants.$inferSelect, "kind"> {
  kind: "human" | "ai" | "system";
}

/** 通過 guard 的操作者：已驗證身分，並選好工作區 */
export interface Viewer extends Person {
  /** 用裝置登入才有；用登入碼或 AI Token 的是 null */
  deviceId: string | null;
}

/** 成員 id → 成員 */
export type People = Map<string, Person>;
/** 依專案存的設定：{ 專案id: 值 } */
export type ByProject<Value> = Record<string, Value | undefined>;

/** db.batch 的一句。文字用 ? 放參數；{ text } 是 Drizzle 的，參數已經編好號（asStatement） */
export type Statement = [sql: string | { text: string }, args: unknown[]];

/** 這次請求的範圍，原樣傳給 core.ts 的權限函式 */
export interface RequestScope {
  mark(stage: string): void;
}

/** core.ts 的 readJson：空的內容是 {}，太大或不是 JSON 會丟 ApiError */
export type ReadJson = (req: Request) => Promise<Record<string, unknown>>;

export interface ApiEnv {
  /** base：這個站的網址，訊息裡的連結用 */
  Bindings: { base: string };
  Variables: { me: Viewer; ctx: RequestScope };
}

/** 查詢參數，重複的取第一個。不用 Hono 的 c.req.query()：壞掉的 % 編碼（例如 %FF）結果跟其他 API 不同 */
export const queryOf = (c: Context): Record<string, string> =>
  Object.fromEntries([...new URL(c.req.url).searchParams].reverse());

/** 不認得的查詢參數回 400：打錯字被默默忽略的話，會拿到不對的資料 */
export function onlyParams(url: URL, allowed: string[], endpoint: string) {
  const unknown = [...new Set(url.searchParams.keys())].filter(
    (name) => !allowed.includes(name),
  );
  if (!unknown.length) return;
  // 兩句分開寫：英文字典照整句比對
  throw new ApiError(
    400,
    "UNKNOWN_PARAM",
    unknown.includes("cursor") && allowed.includes("after")
      ? `${endpoint} 不認得參數 ${unknown.join("、")}；這個端點只收 ${allowed.join("、")}（游標請用 after）`
      : `${endpoint} 不認得參數 ${unknown.join("、")}；這個端點只收 ${allowed.join("、")}`,
  );
}
