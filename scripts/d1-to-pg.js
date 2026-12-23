// 搬家：把 Cloudflare D1 的匯出檔（wrangler d1 export）整份搬到 Postgres。
// 用法（匯出後到切換完成之前，站台要停寫）：
//   npx wrangler@4 d1 export <資料庫名> --remote --output d1.sql
//   DATABASE_URL=postgres://… node scripts/d1-to-pg.js --from d1.sql [--schema 名稱] [--files data/docs] [--skip 表1,表2,表.欄位]
// 做的事：匯出檔先載進暫存的 SQLite，再交給 sqlite-to-pg.js。登入碼（Token 雜湊）、卡號、訊息序號原樣搬。
// 2.1.0 沒有的表或欄位預設停下來；確定不用搬的用 --skip 列出（d1_migrations 是 wrangler 自己的紀錄，一律略過）。
// 專案文件的檔案和自動產生的主密鑰在 R2，不在匯出檔裡，要另外下載：物件的 key 就是 DATA_DIR/docs 底下的路徑
//   （docs/doc_x → DATA_DIR/docs/docs/doc_x、_secrets/model-master-key → DATA_DIR/docs/_secrets/model-master-key）。
//   給 --files 會檢查文件有沒有少。見 docs/migrate-to-postgres.md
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

export async function d1ToPg({ from, to, schema, files, skip = [], log = console.log }) {
  if (!fs.existsSync(from)) throw new Error('找不到匯出檔：' + from);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-d1-'));
  const sqlite = path.join(dir, 'd1.db');
  try {
    loadDump(from, sqlite);
    const ignore = [...ALWAYS_SKIP, ...skip];
    const src = new DatabaseSync(sqlite, { readOnly: true });
    try {
      for (const t of skip) {
        if (t.includes('.')) { log(`略過欄位 ${t}（不搬）`); continue; }
        if (src.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) log(`略過 ${t}（${src.prepare(`SELECT COUNT(*) AS n FROM ${q(t)}`).get().n} 筆，不搬）`);
      }
    } finally { src.close(); }
    return await migrate({ from: sqlite, to, schema, files, ignore, log });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    const argv = process.argv.slice(2);
    const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
    await d1ToPg({ ...parseArgs(argv, process.env), skip: (opt('--skip') || '').split(',').filter(Boolean) });
  } catch (e) {
    console.error(`\n搬家停止：${e.message}`);
    process.exitCode = 1;
  }
}
