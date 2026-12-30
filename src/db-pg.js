// Postgres 連線：開資料庫（自動建表、升級），包成業務程式用的非同步介面（get／all／run／batch）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migratePg } from './migrations.js';
import { onlyReads } from './guarded-writes.js';
import { transactionOn } from './request-transaction.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const SCHEMA_FILE = new URL('./schema.sql', import.meta.url);

// 連線字串去掉密碼，給啟動訊息與錯誤訊息用
export function describeUrl(url) {
  try { const u = new URL(url); return `${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`; } catch { return '（網址格式不對）'; }
}

// 測試用：只准連本機或 CI 的 postgres 服務，其他（含任何雲端、正式庫）一律拒絕
export function assertTestPgUrl(url) {
  let host;
  try { host = new URL(url).hostname; } catch { throw new Error('AIGILE_TEST_PG_URL 格式不對（要像 postgres://postgres:test@127.0.0.1:5432/aigile_test）'); }
  if (!['localhost', '127.0.0.1', '[::1]', '::1', 'postgres'].includes(host)) throw new Error(`測試只准連本機或 CI 的 Postgres（localhost、127.0.0.1、postgres），不連 ${host}`);
  return url;
}
// 測試用：同一個資料夾＝同一個 schema（伺服器重開資料還在），不同資料夾互不影響
const testHash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
export const testSchemaPrefix = (runId = process.env.AIGILE_TEST_PG_RUN_ID) => runId ? `t_${testHash(runId)}_` : 't_';
export const testSchemaFor = dir => testSchemaPrefix() + testHash(path.resolve(dir));

// DATABASE_URL（正式）＞ AIGILE_TEST_PG_URL（測試，只准本機，每個資料夾一個 schema）
export function pgTarget(env, dataDir) {
  if (env.DATABASE_URL) {
    if (!/^postgres(ql)?:\/\//i.test(env.DATABASE_URL)) throw new Error('DATABASE_URL 要是 postgres:// 開頭');
    return { url: env.DATABASE_URL, schema: env.DATABASE_SCHEMA || undefined, test: false };
  }
  if (env.AIGILE_TEST_PG_URL) return { url: assertTestPgUrl(env.AIGILE_TEST_PG_URL), schema: testSchemaFor(dataDir), test: true };
  throw new Error('要設 DATABASE_URL=postgres://使用者:密碼@主機:5432/資料庫。安裝方式見 README「資料庫」');
}

/** 一條不進連線池的專用連線 */
export async function connectPg(url) {
  const client = new pg.Client({ connectionString: url, keepAlive: true, connectionTimeoutMillis: 10_000 });
  try { await client.connect(); }
  catch (e) { throw new Error(`連不上 Postgres（${describeUrl(url)}）：${e.message || e.code}`, { cause: e }); }
  return client;
}

const checkSchemaName = schema => { if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) throw new Error(`DATABASE_SCHEMA 只能用英文字母、數字、底線：${schema}`); };
function createPool(url, { max, schema }) {
  if (schema) checkSchemaName(schema);
  const pool = new pg.Pool({ connectionString: url, keepAlive: true, keepAliveInitialDelayMillis: 10_000, connectionTimeoutMillis: 30_000, max: max ?? (Number(process.env.PG_POOL_MAX) || 20), types, ...(schema ? { options: `-c search_path="${schema}"` } : {}) });
  pool.on('error', e => console.error(`Postgres 連線中斷（${describeUrl(url)}）：${e.message}`)); // 閒置連線斷掉不讓整個程式掛掉
  return pool;
}

/** 只連線，不建表也不升級 */
export const connectDb = (url, options = {}) => pgAdapter(createPool(url, options));

/** 連線、建表、升級到這版 */
export async function openPgDb(url, { legacyProjects = true, max, schema } = {}) {
  if (schema) { // 指定 schema（DATABASE_SCHEMA）：沒有就建，之後所有表都放在裡面
    checkSchemaName(schema);
    const c = await connectPg(url);
    try { await c.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`); }
    catch (e) { if (e.code !== '23505') throw e; } // 另一個程式剛好同時建好：Postgres 的 IF NOT EXISTS 擋不住這種情況
    finally { await c.end(); }
  }
  const pool = createPool(url, { max, schema });
  try {
    const up = await migratePg(pool, { schema: fs.readFileSync(SCHEMA_FILE, 'utf8'), dir: MIGRATIONS_DIR });
    if (up.applied.length) console.log(`資料庫升級：套用 ${up.applied.join('、')}（目前版本 ${up.version}）`);
    if (legacyProjects) await pool.query("INSERT INTO projects (id, name, archived, created_at) VALUES ('預設專案', '預設專案', 0, '2026-01-01T00:00:00.000Z'), ('第二專案', '第二專案', 0, '2026-01-01T00:00:01.000Z') ON CONFLICT DO NOTHING");
    await pool.query('UPDATE participants SET token_expires_at = $1 WHERE token_expires_at = 0', [Date.now() + 24 * 3600_000]); // 邀請進來的人類建立時是 0，補成 24 小時後
  } catch (e) { await pool.end().catch(() => {}); throw e; }

  return pgAdapter(pool);
}

// 讀出來的型別：bigint／numeric → Number、boolean → 1／0、bytea → Uint8Array
export const types = {
  getTypeParser(oid, format) {
    if (oid === 20 || oid === 1700) return Number;
    if (oid === 16) return v => (v === 't' ? 1 : 0);
    const base = pg.types.getTypeParser(oid, format);
    if (oid === 17) return v => { const b = base(v); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); };
    return base;
  },
};

// 業務程式的 SQL 用 ? 放參數（條件常常是一段一段拼起來的，不用自己算號碼），送出前照順序換成 $1、$2…。字串和註解裡的 ? 不動
export function numbered(sql) {
  let n = 0;
  return sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\?/g, part => (part === '?' ? '$' + ++n : part));
}
const texts = new Map(); // SQL 幾乎都是固定文字，換好的留著
// 資料表沒有小數欄位（都是毫秒、次數），BIGINT 不收小數
const whole = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : v);
function toQuery(sql, args) {
  if (typeof sql !== 'string') return { ...sql, values: args.map(whole) }; // Drizzle：參數已經編好號
  let text = texts.get(sql);
  if (!text) {
    if (texts.size > 5000) texts.clear();
    texts.set(sql, text = numbered(sql));
  }
  return { text, values: args.map(whole) };
}
const clean = rows => { for (const r of rows) if ('rowid' in r) delete r.rowid; return rows; }; // SELECT * 不帶出內部流水號

export function pgAdapter(pool) {
  const check = sql => globalThis[Symbol.for('aigile.sqlCheck')]?.((sql.text ?? sql).replaceAll('"', '')); // 只有測試會裝檢查器
  const send = (client, sql, args) => client.query(toQuery(sql, args));
  /** 一條連線一次只能做一件事，照順序排 */
  const next = (t, work) => { const result = t.queue.then(work); t.queue = result.catch(() => {}); return result; };
  /** 交易裡有一句失敗，之後的全部會被 Postgres 拒絕；包一層，讓程式可以接住錯誤（例如重複的 request_id）再繼續 */
  async function guarded(client, work) {
    await client.query('SAVEPOINT step');
    try { const result = await work(); await client.query('RELEASE SAVEPOINT step'); return result; }
    catch (error) { await client.query('ROLLBACK TO SAVEPOINT step').catch(() => {}); throw error; }
  }
  function one(sql, args) {
    check(sql);
    const t = transactionOn(pool);
    if (!t) return send(pool, sql, args);
    return next(t, () => (onlyReads(sql) ? send(t.client, sql, args) : guarded(t.client, () => send(t.client, sql, args))));
  }
  async function steps(client, stmts, { restoreLock, rows, raw }) {
    if (restoreLock) await client.query(`SELECT pg_advisory_xact_lock${restoreLock === 'shared' ? '_shared' : ''}(764138, hashtext(current_schema()))`);
    const results = [];
    for (const [sql, args] of stmts) {
      const result = await send(client, sql, args);
      results.push(raw ? result : rows ? clean(result.rows) : result.rowCount);
    }
    return results;
  }
  return {
    pool,
    async get(sql, ...args) { return clean((await one(sql, args)).rows)[0] ?? null; },
    async all(sql, ...args) { return clean((await one(sql, args)).rows); },
    async run(sql, ...args) { return { changes: (await one(sql, args)).rowCount ?? 0 }; },
    /** Drizzle 用（src/db/client.ts）：config 是 pg 的查詢設定，回傳 pg 原本的結果 */
    query: (config, values = []) => one(config, values),
    /** 全部成功或全部不算。rows：回傳每句 RETURNING 的資料列，不回改了幾列；raw：回傳 pg 原本的結果 */
    async batch(stmts, { restoreLock, rows = false, raw = false } = {}) {
      for (const [sql] of stmts) check(sql);
      const t = transactionOn(pool);
      if (t) return next(t, () => guarded(t.client, () => steps(t.client, stmts, { restoreLock, rows, raw })));
      const c = await pool.connect();
      const dropped = () => {}; // 連線中斷時查詢自己會丟錯；借出來的連線沒有人聽 error 的話，整個程式會結束
      c.on('error', dropped);
      try {
        await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const results = await steps(c, stmts, { restoreLock, rows, raw });
        await c.query('COMMIT');
        return results;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.off('error', dropped); c.release(); }
    },
    // 自動編號（IDENTITY）接到目前最大號之後：備份匯入這種明寫流水號的寫入完要呼叫
    async syncIds() {
      const cols = (await one("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND is_identity = 'YES' AND identity_generation = 'BY DEFAULT'", [])).rows;
      for (const { t, c } of cols) await one(`SELECT setval(pg_get_serial_sequence(quote_ident(current_schema()) || '.' || quote_ident(?), ?), COALESCE((SELECT MAX("${c}") FROM "${t}"), 0) + 1, false)`, [t, c]);
    },
    close() { return pool.end(); },
  };
}
