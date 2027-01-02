// Postgres 連線：開資料庫（自動建表、升級），包成業務程式用的非同步介面（get／all／run／batch）。
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { Statement } from "../api.ts";
import {
  onlyReads,
  type BatchOptions,
  type Database,
  type QueryResult,
} from "../guarded-writes.ts";
import {
  inOrder,
  transactionOn,
  type Connection,
  type Query,
} from "../request-transaction.ts";
import { migratePg } from "./migrations.ts";

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../../migrations/", import.meta.url),
);
const SCHEMA_FILE = new URL("../schema.sql", import.meta.url);

type Sql = Statement[0];
type Pool = InstanceType<typeof pg.Pool>;
interface PoolOptions {
  max?: number;
  /** 所有表都放在這個 schema */
  schema?: string;
}

/** 連線字串去掉密碼，給啟動訊息與錯誤訊息用 */
export function describeUrl(url: string) {
  try {
    const { hostname, port, pathname } = new URL(url);
    return `${hostname}${port ? ":" + port : ""}${pathname}`;
  } catch {
    return "（網址格式不對）";
  }
}

/** 測試用：只准連本機或 CI 的 postgres 服務，其他（含任何雲端、正式庫）一律拒絕 */
export function assertTestPgUrl(url: string) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(
      "AIGILE_TEST_PG_URL 格式不對（要像 postgres://postgres:test@127.0.0.1:5432/aigile_test）",
    );
  }
  if (!["localhost", "127.0.0.1", "[::1]", "::1", "postgres"].includes(host))
    throw new Error(
      `測試只准連本機或 CI 的 Postgres（localhost、127.0.0.1、postgres），不連 ${host}`,
    );
  return url;
}
// 測試用：同一個資料夾＝同一個資料庫（伺服器重開資料還在），不同資料夾互不影響。建立和刪除在 test-database.ts
const testHash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 20);
export const testDatabasePrefix = (
  runId = process.env.AIGILE_TEST_PG_RUN_ID,
) => (runId ? `t_${testHash(runId)}_` : "t_");
export const testDatabaseFor = (dir: string) =>
  testDatabasePrefix() + testHash(path.resolve(dir));
/** 同一台伺服器上的另一個資料庫 */
export function testUrl(base: string, database: string) {
  const url = new URL(assertTestPgUrl(base));
  url.pathname = `/${database}`;
  return url.href;
}

/** DATABASE_URL（正式）＞ AIGILE_TEST_PG_URL（測試，只准本機，每個資料夾一個資料庫） */
export function pgTarget(env: NodeJS.ProcessEnv, dataDir: string) {
  if (env.DATABASE_URL) {
    if (!/^postgres(ql)?:\/\//i.test(env.DATABASE_URL))
      throw new Error("DATABASE_URL 要是 postgres:// 開頭");
    return {
      url: env.DATABASE_URL,
      schema: env.DATABASE_SCHEMA || undefined,
      test: false,
    };
  }
  if (env.AIGILE_TEST_PG_URL)
    return {
      url: testUrl(env.AIGILE_TEST_PG_URL, testDatabaseFor(dataDir)),
      schema: undefined,
      test: true,
    };
  throw new Error(
    "要設 DATABASE_URL=postgres://使用者:密碼@主機:5432/資料庫。安裝方式見 README「資料庫」",
  );
}

/** 一條不進連線池的專用連線 */
export async function connectPg(url: string) {
  const client = new pg.Client({
    connectionString: url,
    keepAlive: true,
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
  } catch (error) {
    const { message, code } = error as NodeJS.ErrnoException;
    throw new Error(
      `連不上 Postgres（${describeUrl(url)}）：${message || code}`,
      { cause: error },
    );
  }
  return client;
}

/** 名稱會直接寫進 SQL，只准這些字 */
function checkSchemaName(schema: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema))
    throw new Error(`DATABASE_SCHEMA 只能用英文字母、數字、底線：${schema}`);
}
function createPool(url: string, { max, schema }: PoolOptions) {
  if (schema) checkSchemaName(schema);
  const options = {
    connectionString: url,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    connectionTimeoutMillis: 30_000,
    max: max ?? (Number(process.env.PG_POOL_MAX) || 20),
    types,
    pipeline: true, // 幾句一起送，不用一句一句等回應
    ...(schema ? { options: `-c search_path="${schema}"` } : {}),
  };
  const pool = new pg.Pool(options);
  // 閒置連線斷掉不讓整個程式掛掉
  pool.on("error", (error) =>
    console.error(`Postgres 連線中斷（${describeUrl(url)}）：${error.message}`),
  );
  return pool;
}

/** 只連線，不建表也不升級 */
export const connectDb = (url: string, options: PoolOptions = {}) =>
  pgAdapter(createPool(url, options));

/** 連線、建表、升級到這版 */
export async function openPgDb(
  url: string,
  {
    legacyProjects = true,
    max,
    schema,
  }: PoolOptions & { legacyProjects?: boolean } = {},
) {
  if (schema) {
    // 指定 schema（DATABASE_SCHEMA）：沒有就建，之後所有表都放在裡面
    checkSchemaName(schema);
    const client = await connectPg(url);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    } catch (error) {
      // 另一個程式剛好同時建好：Postgres 的 IF NOT EXISTS 擋不住這種情況
      if ((error as NodeJS.ErrnoException).code !== "23505") throw error;
    } finally {
      await client.end();
    }
  }
  const pool = createPool(url, { max, schema });
  try {
    const { applied, version } = await migratePg(pool, {
      schema: fs.readFileSync(SCHEMA_FILE, "utf8"),
      dir: MIGRATIONS_DIR,
    });
    if (applied.length)
      console.log(
        `資料庫升級：套用 ${applied.join("、")}（目前版本 ${version}）`,
      );
    if (legacyProjects)
      await pool.query(
        "INSERT INTO projects (id, name, archived, created_at) VALUES ('預設專案', '預設專案', 0, '2026-01-01T00:00:00.000Z'), ('第二專案', '第二專案', 0, '2026-01-01T00:00:01.000Z') ON CONFLICT DO NOTHING",
      );
    // 邀請進來的人類建立時是 0，補成 24 小時後。雲端 AI 的 0 是不會過期，不能動
    await pool.query(
      "UPDATE participants SET token_expires_at = $1 WHERE token_expires_at = 0 AND kind = 'human'",
      [Date.now() + 24 * 3600_000],
    );
  } catch (error) {
    await pool.end().catch(() => {});
    throw error;
  }

  return pgAdapter(pool);
}

/** Postgres 的型別編號 */
const OID = { bool: 16, bytea: 17, bigint: 20, numeric: 1700 };
/** 讀出來的型別：bigint／numeric → Number、boolean → 1／0、bytea → Uint8Array */
export const types = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    if (oid === OID.bigint || oid === OID.numeric) return Number;
    if (oid === OID.bool) return (value) => (value === "t" ? 1 : 0);
    const base = pg.types.getTypeParser(oid, format);
    if (oid === OID.bytea)
      return (value) => {
        const bytes = base(value) as Buffer;
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      };
    return base;
  },
};

/** 業務程式的 SQL 用 ? 放參數（條件常常是一段一段拼起來的，不用自己算號碼），送出前照順序換成 $1、$2…。字串和註解裡的 ? 不動 */
function numbered(sql: string) {
  let count = 0;
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\?/g, (part) =>
    part === "?" ? "$" + ++count : part,
  );
}
/** SQL 幾乎都是固定文字，換好的留著 */
const texts = new Map<string, string>();
/** 資料表沒有小數欄位（都是毫秒、次數），BIGINT 不收小數 */
const whole = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.round(value)
    : value;
function toQuery(sql: Sql, args: unknown[]): Query {
  if (typeof sql !== "string") return { ...sql, values: args.map(whole) }; // Drizzle：參數已經編好號
  let text = texts.get(sql);
  if (!text) {
    if (texts.size > 5000) texts.clear();
    texts.set(sql, (text = numbered(sql)));
  }
  return { text, values: args.map(whole) };
}
/** SELECT * 不帶出內部流水號 */
function clean(rows: QueryResult["rows"]) {
  for (const row of rows) if ("rowid" in row) delete row.rowid;
  return rows;
}
const isRejected = (each: PromiseSettledResult<unknown>) =>
  each.status === "rejected";
type SqlCheck = (sql: string) => void;
/** 只有測試會裝檢查器 */
const check = (sql: Sql) =>
  (globalThis as { [name: symbol]: SqlCheck | undefined })[
    Symbol.for("aigile.sqlCheck")
  ]?.((typeof sql === "string" ? sql : sql.text).replaceAll('"', ""));

export function pgAdapter(pool: Pool) {
  const send = (client: Pick<Connection, "query">, sql: Sql, args: unknown[]) =>
    client.query(toQuery(sql, args));
  /**
   * 交易裡有一句失敗，之後的全部會被 Postgres 拒絕；包一層，讓程式可以接住錯誤（例如重複的 request_id）再繼續。
   * 前後兩句跟 work 一起送，只等資料庫一次
   */
  async function guarded<Result>(
    client: Connection,
    work: () => Promise<Result>,
  ) {
    const [saved, result, released] = await Promise.allSettled([
      client.query("SAVEPOINT step"),
      work(),
      client.query("RELEASE SAVEPOINT step"),
    ]);
    const failed = [saved, result, released].find(isRejected);
    if (!failed) return (result as PromiseFulfilledResult<Result>).value;
    await client.query("ROLLBACK TO SAVEPOINT step").catch(() => {});
    throw failed.reason;
  }
  function one(sql: Sql, args: unknown[]): Promise<QueryResult> {
    check(sql);
    const t = transactionOn(pool);
    if (!t) return send(pool, sql, args);
    const isRead = onlyReads(sql);
    return inOrder(
      t,
      () =>
        isRead
          ? send(t.client, sql, args)
          : guarded(t.client, () => send(t.client, sql, args)),
      isRead,
    );
  }
  /** 全部一起送。有一句失敗，後面的 Postgres 都不會做；丟第一個錯誤 */
  async function steps(
    client: Connection,
    statements: Statement[],
    { restoreLock, rows, raw }: BatchOptions,
  ) {
    const kind = restoreLock === "shared" ? "_shared" : "";
    const lock = `SELECT pg_advisory_xact_lock${kind}(764138, hashtext(current_schema()))`;
    const sent = await Promise.allSettled([
      ...(restoreLock ? [client.query(lock)] : []),
      ...statements.map(([sql, args]) => send(client, sql, args)),
    ]);
    const failed = sent.find(isRejected);
    if (failed) throw failed.reason;
    const results = (sent as PromiseFulfilledResult<QueryResult>[]).slice(
      restoreLock ? 1 : 0,
    );
    return results.map(({ value }) =>
      raw ? value : rows ? clean(value.rows) : value.rowCount,
    );
  }
  return {
    pool,
    async get<Row>(sql: string, ...args: unknown[]) {
      return (clean((await one(sql, args)).rows) as Row[])[0] ?? null;
    },
    async all<Row>(sql: string, ...args: unknown[]) {
      return clean((await one(sql, args)).rows) as Row[];
    },
    async run(sql: Sql, ...args: unknown[]) {
      return { changes: (await one(sql, args)).rowCount ?? 0 };
    },
    /** Drizzle 用（src/db/client.ts）：config 是 pg 的查詢設定，回傳 pg 原本的結果 */
    query: (config: Sql, values: unknown[] = []) => one(config, values),
    /** 全部成功或全部不算 */
    async batch<Result = number>(
      statements: Statement[],
      options: BatchOptions = {},
    ) {
      for (const [sql] of statements) check(sql);
      const t = transactionOn(pool);
      if (t)
        return inOrder(t, () =>
          guarded(t.client, () => steps(t.client, statements, options)),
        ) as Promise<Result[]>;
      const client = await pool.connect();
      const dropped = () => {}; // 連線中斷時查詢自己會丟錯；借出來的連線沒有人聽 error 的話，整個程式會結束
      client.on("error", dropped);
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const results = await steps(client, statements, options);
        await client.query("COMMIT");
        return results as Result[];
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.off("error", dropped);
        client.release();
      }
    },
    /** 自動編號（IDENTITY）接到目前最大號之後：備份匯入這種明寫流水號的寫入完要呼叫 */
    async syncIds() {
      const { rows } = await one(
        "SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND is_identity = 'YES' AND identity_generation = 'BY DEFAULT'",
        [],
      );
      for (const { t, c } of rows)
        await one(
          `SELECT setval(pg_get_serial_sequence(quote_ident(current_schema()) || '.' || quote_ident(?), ?), COALESCE((SELECT MAX("${c}") FROM "${t}"), 0) + 1, false)`,
          [t, c],
        );
    },
    close: () => pool.end(),
  } satisfies Database & Record<string, unknown>;
}
