// 測試共用：開一個 Postgres 資料庫。同一個檔案路徑對到同一個 schema（重開資料還在），不同路徑互不影響。
// 安全：AIGILE_TEST_PG_URL 只准本機（localhost、127.0.0.1）或 CI 的 postgres 服務，其他一律拒跑，絕不連正式庫。
import path from 'node:path';
import pg from 'pg';
import { assertTestPgUrl, connectDb, openPgDb, testSchemaFor, types } from '../src/node/db-pg.ts';

export const TEST_PG_URL = process.env.AIGILE_TEST_PG_URL ? assertTestPgUrl(process.env.AIGILE_TEST_PG_URL) : '';
if (!TEST_PG_URL) {
  console.error(`測試要有本機的 Postgres。先開一個，再設 AIGILE_TEST_PG_URL：
  docker run -d --name aigile-test-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=aigile_test -p 127.0.0.1:5432:5432 postgres:18-alpine -c max_connections=300
  AIGILE_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/aigile_test npm test
用完連資料一起刪（少了 -v 會留下好幾 GB 的 volume）：
  docker rm -fv aigile-test-pg`);
  process.exit(1);
}

// 伺服器用 DATA_DIR 決定 schema；測試直接開的 <DATA_DIR>/switch.db 也用同一個資料夾，兩邊才會看到同一份資料。
// 其他檔名（同一個資料夾開好幾個庫）各用自己的路徑
const schemaOf = file => testSchemaFor(path.basename(file) === 'switch.db' ? path.dirname(file) : file);

export const openTestDb = (file, opts = {}) => openPgDb(TEST_PG_URL, { ...opts, schema: schemaOf(file), max: 4 });

// 資料表名稱
export async function tableNames(db) {
  return (await db.all("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'")).map(r => r.name);
}

// 測試直接改伺服器（server.js）的資料：例如把時間改成過去。只連線，不升級、不加專案。用完 await close()
export const peekTestDb = async file => connectDb(TEST_PG_URL, { schema: schemaOf(file), max: 2 });

/** 空的 schema，給升級測試自己建表：{ pool, schema, rows(sql, values) }。只有一條連線，用完 await pool.end() */
export async function emptySchema(file) {
  const schema = schemaOf(file);
  const pool = new pg.Pool({ connectionString: TEST_PG_URL, max: 1, types, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA ${schema}`);
  return { pool, schema, rows: async (sql, values) => (await pool.query(sql, values)).rows };
}

/** 查詢計畫（文字）。不准整張掃，資料再少也看得出來有沒有索引可以用 */
export async function explain(db, sql, ...args) {
  const query = typeof sql === 'string' ? 'EXPLAIN ' + sql : { text: 'EXPLAIN ' + sql.text }; // 物件是 Drizzle 送的，參數已經編好號
  const [, plan] = await db.batch([['SET LOCAL enable_seqscan = off', []], [query, args]], { rows: true });
  return plan.map(row => row['QUERY PLAN']).join('\n');
}

// 計畫裡把整張表讀完的步驟：沒有索引條件（用索引從頭讀到尾也算）。照索引順序拿第一筆就停的不算
export function fullReads(plan, tables) {
  const steps = plan.split('->');
  return steps.filter((step, i) => new RegExp(`Scan.* on (${tables.join('|')})\\b`).test(step) && !/(Index|Recheck) Cond:/.test(step) && !(/Limit/.test(steps[i - 1]) && !/Filter:/.test(step)));
}
