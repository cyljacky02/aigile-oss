// 搬家：把 SQLite 的資料（data/switch.db）整份搬到 Postgres。1.0 到 2.1.0 的站都能直接搬。完整步驟見 docs/migrate-to-postgres.md
// 用法（先停掉伺服器）：
//   node scripts/sqlite-to-pg.js --from data/switch.db --to postgres://使用者:密碼@主機:5432/資料庫 [--schema 名稱] [--files data/docs]
//   --to 不給就用 DATABASE_URL；--schema 不給就用 DATABASE_SCHEMA（都沒有＝public）
//   --files：專案文件的資料夾，沒給就看來源旁邊的 docs。只檢查檔案在不在，不搬
// 做的事：
//   1. 檢查來源沒有損壞，複製一份到暫存資料夾，在複本上升級到 2.1.0 的結構。來源檔案不會改
//   2. 檢查目標是空的（有資料就停，不會蓋掉），建好 2.1.0 的結構
//   3. 一張一張照原本順序搬，搬完逐列逐欄讀回來比對，再檢查全部外鍵。整個在一個交易裡，對不上就全部回復
//   4. 照一般的升級檔升到這版
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describeUrl, openPgDb } from '../src/db-pg.js';
import { listMigrations, migratePg } from '../src/migrations.js';
import { LEGACY_MIGRATIONS, POSTGRES_BASELINE, upgradedCopy } from './legacy-sqlite/upgrade.mjs';

const PAGE_ROWS = 500, PAGE_BYTES = 8 * 1024 * 1024;
const SKIP = ['sqlite_sequence', 'schema_migrations']; // 升級紀錄由目標自己建；sqlite_sequence 是 SQLite 內部用的

export function parseArgs(argv, env = {}) {
  const opt = k => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  const from = opt('--from');
  const to = opt('--to') || env.DATABASE_URL;
  const schema = opt('--schema') || env.DATABASE_SCHEMA || undefined;
  if (!from) throw new Error('要給來源：--from data/switch.db');
  if (!to) throw new Error('要給目標：--to postgres://…（或設 DATABASE_URL）');
  if (!/^postgres(ql)?:\/\//i.test(to)) throw new Error('目標要是 postgres:// 開頭');
  return { from: path.resolve(from), to, schema, ...(opt('--files') ? { files: path.resolve(opt('--files')) } : {}) };
}

const q = name => `"${name.replace(/"/g, '""')}"`;
const lit = s => `'${String(s).replace(/'/g, "''")}'`;

// SQLite 的值換成 Postgres 收得下的：小數放在整數欄位 → 四捨五入；文字裡的 NUL 字元 → 拿掉
function toPg(v) {
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  if (typeof v === 'number' && !Number.isInteger(v) && Number.isFinite(v)) return Math.round(v);
  if (typeof v === 'string' && v.includes('\0')) return v.replaceAll('\0', '');
  return v;
}
// 比對用：兩邊化成同一種寫法。Postgres 的 bigint 讀出來是文字
const plain = v => (Buffer.isBuffer(v) ? 'b:' + v.toString('base64') : v === null || v === undefined ? null : String(v));

/** 有 NUL 字元的文字欄位。Node 22 讀這種文字只會讀到 NUL 為止，後面的不見了也不報錯，所以要另外當位元組讀 */
function columnsWithNul(src, table, cols) {
  const has = c => `MAX(typeof(${q(c)}) = 'text' AND instr(${q(c)}, char(0)) > 0) AS ${q(c)}`;
  const found = src.prepare(`SELECT ${cols.map(has).join(', ')} FROM ${q(table)}`).get();
  return new Set(cols.filter(c => found[c]));
}

/** 來源的資料列照 rowid 一頁一頁給；大的附件不會一次全部讀進記憶體 */
function* pages(src, table, cols) {
  const nul = columnsWithNul(src, table, cols), text = new TextDecoder();
  const read = c => (nul.has(c) ? `CASE typeof(${q(c)}) WHEN 'text' THEN CAST(${q(c)} AS BLOB) ELSE ${q(c)} END AS ${q(c)}` : q(c));
  let rows = [], bytes = 0;
  for (const row of src.prepare(`SELECT ${cols.map(read).join(', ')} FROM ${q(table)} ORDER BY rowid`).iterate()) {
    const values = cols.map(c => toPg(nul.has(c) && row[c] instanceof Uint8Array ? text.decode(row[c]) : row[c]));
    rows.push(values);
    bytes += values.reduce((n, v) => n + (typeof v === 'string' || Buffer.isBuffer(v) ? v.length : 8), 0);
    if (rows.length >= PAGE_ROWS || bytes >= PAGE_BYTES) { yield rows; rows = []; bytes = 0; }
  }
  if (rows.length) yield rows;
}

/** 目標要是空的。建好 2.1.0 的結構，跟從 2.1.0 升級的站走同一條路 */
async function prepareTarget(to, schema) {
  const pool = new pg.Pool({ connectionString: to, max: 1, ...(schema ? { options: `-c search_path=${q(schema)}` } : {}) });
  try {
    if (schema) await pool.query(`CREATE SCHEMA IF NOT EXISTS ${q(schema)}`);
    const exists = (await pool.query("SELECT to_regclass('schema_migrations') AS t")).rows[0].t;
    const applied = exists ? (await pool.query('SELECT name FROM schema_migrations')).rows.map(r => r.name) : [];
    const baseline = listMigrations(LEGACY_MIGRATIONS).map(f => f.name);
    for (const t of applied.length ? ['participants', 'messages', 'cards', 'projects'] : []) {
      const { n } = (await pool.query(`SELECT COUNT(*) AS n FROM ${q(t)}`)).rows[0];
      if (Number(n)) throw new Error(`目標不是空的：${t} 已經有 ${n} 筆。請換一個空的資料庫（或 --schema 換一個新的 schema）`);
    }
    if (applied.length && (applied.length !== baseline.length || baseline.some(name => !applied.includes(name)))) throw new Error('目標已經開過新版的伺服器。請換一個空的資料庫（或 --schema 換一個新的 schema）');
    await migratePg(pool, { schema: fs.readFileSync(POSTGRES_BASELINE, 'utf8'), dir: LEGACY_MIGRATIONS });
  } finally { await pool.end(); }
}

/** 專案文件的本體不在資料庫裡：回傳少了哪些檔案 */
export function missingFiles(src, dir) {
  const docs = src.prepare('SELECT id, name, size FROM docs').all();
  return docs.filter(d => { try { return fs.statSync(path.join(dir, 'docs', d.id)).size !== Number(d.size); } catch { return true; } });
}

/** ignore：來源有、這版程式沒有也不用搬的表或「表.欄位」（d1-to-pg.js 用） */
export async function migrate({ from, to, schema, files = path.join(path.dirname(from), 'docs'), ignore = [], log = console.log }) {
  if (!fs.existsSync(from)) throw new Error('找不到來源資料庫：' + from);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-sqlite-')), copy = path.join(temp, 'source.db');
  let src;
  try {
    const upgraded = upgradedCopy(from, copy);
    if (upgraded.length) log(`來源的複本已升級到 2.1.0（${upgraded.length} 個升級檔）。原本的檔案沒有改`);
    src = new DatabaseSync(copy, { readOnly: true });
    await prepareTarget(to, schema);
    const counts = await copyAll(src, { to, schema, ignore, log });
    await (await openPgDb(to, { legacyProjects: false, schema, max: 1 })).close(); // 升到這版
    log(`\n完成：${counts.length} 張表、共 ${counts.reduce((s, c) => s + c.rows, 0)} 筆，逐欄比對一致。目標：${describeUrl(to)}${schema ? '（schema ' + schema + '）' : ''}`);
    const missing = missingFiles(src, files);
    if (missing.length) log(`⚠ ${missing.length} 份專案文件在 ${files} 找不到或大小不同，例如「${missing[0].name}」（docs/${missing[0].id}）。伺服器的 DATA_DIR 要帶著原本的 docs 資料夾`);
    return counts;
  } finally {
    src?.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function copyAll(src, { to, schema, ignore, log }) {
  const client = new pg.Client({ connectionString: to, ...(schema ? { options: `-c search_path=${q(schema)}` } : {}) });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE workspaces IN SHARE ROW EXCLUSIVE MODE');
    const configured = await client.query(`SELECT 1 FROM workspaces
      WHERE id <> 'default' OR name <> '' OR create_projects <> 'admins' OR revision <> 0
        OR delete_own_messages <> 'members' OR recovery_days <> 30 LIMIT 1`);
    if (configured.rowCount) throw new Error('目標不是空的：已有工作區設定。請換一個空的資料庫或 schema');
    const columns = new Map();
    for (const r of (await client.query(`SELECT table_name AS t, column_name AS c, is_identity = 'YES' AS identity FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name <> 'rowid'`)).rows) {
      if (!columns.has(r.t)) columns.set(r.t, new Map());
      columns.get(r.t).set(r.c, r.identity);
    }
    // 自動編號記到的最高號：最後幾筆刪掉過的話會比 MAX 大，接號要照它，不然序號重用、大家的游標會漏讀
    const highest = new Map(src.prepare('SELECT name, seq FROM sqlite_sequence').all().map(r => [r.name, Number(r.seq)]));
    // 外鍵改成最後才檢查：照表名順序搬時，指到別張表（或同表後面幾筆）會先被擋
    const fks = (await client.query("SELECT conrelid::regclass::text AS t, conname AS c FROM pg_constraint WHERE contype = 'f' AND NOT condeferrable AND connamespace = current_schema()::regnamespace")).rows;
    for (const { t, c } of fks) await client.query(`ALTER TABLE ${t} ALTER CONSTRAINT ${q(c)} DEFERRABLE INITIALLY DEFERRED`);
    // 搬資料不是新的事件，不能觸發對外投遞
    const triggers = (await client.query("SELECT tgrelid::regclass::text AS t, tgname AS n FROM pg_trigger JOIN pg_class c ON c.oid = tgrelid WHERE NOT tgisinternal AND c.relnamespace = current_schema()::regnamespace")).rows;
    for (const { t, n } of triggers) await client.query(`ALTER TABLE ${t} DISABLE TRIGGER ${q(n)}`);

    const tables = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name).filter(t => !SKIP.includes(t) && !ignore.includes(t));
    const counts = [];
    for (const t of tables) {
      const dest = columns.get(t);
      if (!dest) throw new Error(`2.1.0 沒有 ${t} 表：來源不是正式版本的資料庫`);
      const cols = src.prepare('SELECT name FROM pragma_table_info(?)').all(t).map(c => c.name).filter(c => !ignore.includes(`${t}.${c}`));
      const extra = cols.filter(c => !dest.has(c));
      if (extra.length) throw new Error(`2.1.0 的 ${t} 表少了欄位：${extra.join('、')}`);
      await client.query(`DELETE FROM ${q(t)}`); // 只可能有建表時寫的預設值，用來源的
      let rows = 0;
      for (const page of pages(src, t, cols)) {
        const values = page.flat();
        const tuples = page.map((_, r) => `(${cols.map((_c, i) => '$' + (r * cols.length + i + 1)).join(', ')})`);
        try { await client.query(`INSERT INTO ${q(t)} (${cols.map(q).join(', ')}) VALUES ${tuples.join(', ')}`, values); }
        catch (e) { throw new Error(`搬 ${t} 失敗（第 ${rows + 1}～${rows + page.length} 筆附近）：${e.message}`); }
        rows += page.length;
      }
      await verify(client, src, t, cols, rows);
      for (const [c, identity] of dest) if (identity) await client.query(`SELECT setval(pg_get_serial_sequence(${lit(schema ? `${q(schema)}.${q(t)}` : q(t))}, ${lit(c)}), GREATEST(COALESCE((SELECT MAX(${q(c)}) FROM ${q(t)}), 0), ${Math.trunc(highest.get(t) || 0)}) + 1, false)`);
      log(`✓ ${t.padEnd(28)} ${String(rows).padStart(8)} 筆`);
      counts.push({ table: t, rows });
    }
    try { await client.query('SET CONSTRAINTS ALL IMMEDIATE'); } // 這裡一次檢查全部外鍵
    catch (e) { throw new Error(`來源的資料指到不存在的列：${e.message}（${e.detail || ''}）`); }
    for (const { t, n } of triggers) await client.query(`ALTER TABLE ${t} ENABLE TRIGGER ${q(n)}`);
    for (const { t, c } of fks) await client.query(`ALTER TABLE ${t} ALTER CONSTRAINT ${q(c)} NOT DEFERRABLE`);
    await client.query('COMMIT');
    // 剛灌完的表沒有統計資訊，查詢計畫會以為只有幾筆（讀訊息列表慢 100 倍）；不等自動分析
    for (const t of tables) await client.query(`ANALYZE ${q(t)}`);
    return counts;
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
  finally { await client.end(); }
}

/** 從 Postgres 照搬進去的順序讀回來，逐列逐欄跟來源比 */
async function verify(client, src, table, cols, total) {
  let after = 0, seen = 0;
  for (const page of pages(src, table, cols)) {
    const { rows } = await client.query({ text: `SELECT rowid, ${cols.map(q).join(', ')} FROM ${q(table)} WHERE rowid > $1 ORDER BY rowid LIMIT ${page.length}`, values: [after], rowMode: 'array' });
    page.forEach((row, i) => cols.forEach((c, k) => {
      if (plain(row[k]) !== plain(rows[i]?.[k + 1])) throw new Error(`${table} 第 ${seen + i + 1} 筆的 ${c} 搬過去後不一樣，已全部回復`);
    }));
    after = rows.at(-1)[0];
    seen += page.length;
  }
  const { n } = (await client.query(`SELECT COUNT(*) AS n FROM ${q(table)}`)).rows[0];
  if (Number(n) !== total) throw new Error(`${table} 筆數對不上（${total} → ${n}），已全部回復`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    await migrate(parseArgs(process.argv.slice(2), process.env));
  } catch (e) {
    console.error(`\n搬家停止：${e.message}`);
    process.exitCode = 1;
  }
}
