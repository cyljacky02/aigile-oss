// pg 沒有附型別，也不多裝 @types/pg：只寫這裡用到的部分。
// 不匯出個別名稱：drizzle-orm 也會找 pg 的型別，要跟 src/ 檢查時的結果一樣
declare module "pg" {
  import type { Socket } from "node:net";

  interface Query {
    text: string;
    values?: unknown[];
  }
  interface Result {
    rows: Record<string, unknown>[];
    rowCount: number | null;
  }
  interface Options {
    connectionString: string;
    keepAlive?: boolean;
    keepAliveInitialDelayMillis?: number;
    connectionTimeoutMillis?: number;
    /** 送給 Postgres 的啟動參數，例如 -c search_path=… */
    options?: string;
    max?: number;
    types?: { getTypeParser(oid: number, format?: string): Parser };
  }
  type Parser = (value: string) => unknown;
  class Client {
    constructor(options: Options);
    /** pg 沒有寫在文件裡：底下的連線，要直接切斷時用 */
    connection: { stream: Socket };
    connect(): Promise<unknown>;
    query(query: string | Query, values?: unknown[]): Promise<Result>;
    on(event: "error", listener: (error: Error) => void): this;
    on(event: "end", listener: () => void): this;
    on(
      event: "notification",
      listener: (message: { payload?: string }) => void,
    ): this;
    off(event: "error", listener: (error: Error) => void): this;
    end(): Promise<void>;
  }
  class PoolClient extends Client {
    release(error?: Error): void;
  }
  interface Pool {
    options: { max: number };
    connect(): Promise<PoolClient>;
    query(query: string | Query, values?: unknown[]): Promise<Result>;
    on(event: "error", listener: (error: Error) => void): this;
    end(): Promise<void>;
  }
  const pg: {
    Client: typeof Client;
    Pool: new (options: Options) => Pool;
    types: { getTypeParser(oid: number, format?: string): Parser };
  };
  export default pg;
}
