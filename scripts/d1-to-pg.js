// 搬家：把 Cloudflare D1 的匯出檔（wrangler d1 export）整份搬到 Postgres。
// 用法（匯出後到切換完成之前，站台要停寫）：
//   npx wrangler@4 d1 export <資料庫名> --remote --output d1.sql
//   DATABASE_URL=postgres://… node scripts/d1-to-pg.js --from d1.sql [--schema 名稱] [--skip 表1,表2,表.欄位] [--keep-sqlite 檔名]
// 做的事：匯出檔先載進暫存的 SQLite，再交給 sqlite-to-pg.js（目標要是空的、一個交易搬完、逐表比筆數、接流水號），
//   最後逐表逐欄比對內容。登入碼（Token 雜湊）、卡號、訊息序號原樣搬。
// 這版程式沒有的表或欄位預設停下來；確定不用搬的用 --skip 列出（d1_migrations 是 wrangler 自己的紀錄，一律略過）。
// 專案文件區的檔案和自動產生的主密鑰在 R2，不在匯出檔裡，要另外下載：物件的 key 就是 DATA_DIR/docs 底下的路徑
//   （docs/doc_x → DATA_DIR/docs/docs/doc_x、_secrets/model-master-key → DATA_DIR/docs/_secrets/model-master-key）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { migrate, parseArgs } from './sqlite-to-pg.js';

const q = name => `"${name.replace(/"/g, '""')}"`;
const ALWAYS_SKIP = ['d1_migrations', '_cf_KV', '_cf_METADATA'];

export function loadDump(sqlFile, dbFile) {
  const db = new DatabaseSync(dbFile, { enableForeignKeyConstraints: false });
  try {
    db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; BEGIN'); // 暫存檔，壞了重載即可；不包成一個交易的話每句寫一次磁碟，幾十 MB 要跑很久
    db.exec(fs.readFileSync(sqlFile, 'utf8'));
    db.exec('COMMIT');
  } finally { db.close(); }
}

// 比對用：兩邊的值化成同一種寫法（數字、位元組），其他原樣
const norm = v => {
  if (v === null || v === undefined) return null;
  if (v instanceof Uint8Array) return 'b:' + Buffer.from(v).toString('base64');
  if (typeof v === 'number') return String(Number.isInteger(v) ? v : Math.round(v));
  if (typeof v === 'boolean') return v ? '1' : '0';
  return String(v);
};

// 逐表逐欄比內容（不看順序）。回傳內容不同的表名
export async function compare({ from, to, schema, ignore = [] }) {
  const pg = (await import('pg')).default;
  const src = new DatabaseSync(from, { readOnly: true });
  const client = new pg.Client({ connectionString: to, ...(schema ? { options: `-c search_path=${q(schema)}` } : {}) });
  await client.connect();
  try {
    const tables = src.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name)
      .filter(t => !['sqlite_sequence', 'schema_migrations', ...ignore].includes(t));
    const different = [];
    for (const t of tables) {
      const cols = src.prepare(`PRAGMA table_info(${q(t)})`).all().map(c => c.name).filter(c => !ignore.includes(`${t}.${c}`));
      const key = r => JSON.stringify(cols.map(c => norm(r[c])));
      const a = src.prepare(`SELECT ${cols.map(q).join(', ')} FROM ${q(t)}`).all().map(key).sort();
      const b = (await client.query(`SELECT ${cols.map(q).join(', ')} FROM ${q(t)}`)).rows.map(key).sort();
      if (a.length !== b.length || a.some((v, i) => v !== b[i])) different.push(t);
    }
    return { tables: tables.length, different };
  } finally { await client.end(); src.close(); }
}

export async function d1ToPg({ from, to, schema, skip = [], keepSqlite, log = console.log }) {
  if (!fs.existsSync(from)) throw new Error('找不到匯出檔：' + from);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-d1-'));
  const sqlite = keepSqlite ? path.resolve(keepSqlite) : path.join(dir, 'd1.db');
  try {
    if (fs.existsSync(sqlite)) throw new Error('暫存的 SQLite 檔已經存在：' + sqlite);
    loadDump(from, sqlite);
    const ignore = [...ALWAYS_SKIP, ...skip];
    const src = new DatabaseSync(sqlite, { readOnly: true });
    try {
      for (const t of skip) {
        if (t.includes('.')) { log(`略過欄位 ${t}（不搬）`); continue; }
        if (src.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) log(`略過 ${t}（${src.prepare(`SELECT COUNT(*) AS n FROM ${q(t)}`).get().n} 筆，不搬）`);
      }
    } finally { src.close(); }
    const counts = await migrate({ from: sqlite, to, schema, ignore, log });
    const same = await compare({ from: sqlite, to, schema, ignore });
    if (same.different.length) throw new Error(`已搬完但內容不同：${same.different.join('、')}。不要切換過去，清空目標查原因後重搬`);
    log(`內容比對：${same.tables} 張表逐欄一致`);
    return counts;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    const argv = process.argv.slice(2);
    const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
    await d1ToPg({ ...parseArgs(argv, process.env), skip: (opt('--skip') || '').split(',').filter(Boolean), keepSqlite: opt('--keep-sqlite') });
  } catch (e) {
    console.error(`\n搬家停止：${e.message}`);
    process.exitCode = 1;
  }
}
