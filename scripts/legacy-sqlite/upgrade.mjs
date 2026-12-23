// 舊的 SQLite 站搬家前的準備：複製一份，在複本上套完 migrations/（001～051），變成 2.1.0 的結構。原本的檔案只讀不寫。
// 2.1.0 是最後一個支援 SQLite 的版本，這個資料夾的內容不會再改：
//   migrations/、schema-v2.1.0.sql   SQLite 的升級檔和完整結構
//   postgres-v2.1.0.sql              同一版的 PostgreSQL 結構。資料先搬進這個結構，再照一般的升級檔升到最新
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { listMigrations, planMigrations } from '../../src/migrations.js';

const here = name => fileURLToPath(new URL(name, import.meta.url));
export const LEGACY_MIGRATIONS = here('./migrations/');
export const POSTGRES_BASELINE = here('./postgres-v2.1.0.sql');
const SCHEMA = here('./schema-v2.1.0.sql');

/** 照編號套升級檔，每個一個交易。全新的資料庫直接建最新結構 */
export function migrateSqlite(db, { schema = fs.readFileSync(SCHEMA, 'utf8'), dir = LEGACY_MIGRATIONS } = {}) {
  const fresh = !db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'participants'").get();
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const plan = planMigrations({ fresh, applied: db.prepare('SELECT name FROM schema_migrations').all().map(r => r.name), files: listMigrations(dir) });
  if (plan.unknown.length) throw new Error(`來源套過 2.1.0 沒有的升級（${plan.unknown.join('、')}），不是正式版本的資料庫`);
  const done = db.prepare('INSERT OR IGNORE INTO schema_migrations (name, applied_at) VALUES (?, ?)'), now = new Date().toISOString();
  for (const file of plan.apply) {
    db.exec('BEGIN');
    try { db.exec(file.sql); done.run(file.name, now); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw new Error(`來源升級到 2.1.0 失敗：${file.name}：${e.message}`); }
  }
  db.exec(schema); // 補新的表與索引（全部 IF NOT EXISTS）
  for (const name of plan.mark) done.run(name, now);
  return plan.apply.map(file => file.name);
}

/** 檢查來源、複製到 to、升級複本。回傳套了哪些升級 */
export function upgradedCopy(from, to) {
  const source = new DatabaseSync(from, { readOnly: true });
  try {
    if (!source.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'participants'").get()) throw new Error('來源不是 Aigile-Switch 的資料庫（沒有 participants 表）');
    const bad = source.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]).filter(line => line !== 'ok');
    if (bad.length) throw new Error(`來源檔案損壞：${bad.slice(0, 3).join('；')}`);
    source.prepare('VACUUM INTO ?').run(to);
  } finally { source.close(); }
  const copy = new DatabaseSync(to);
  try { return migrateSqlite(copy); } finally { copy.close(); }
}
