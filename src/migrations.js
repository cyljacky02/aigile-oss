// 資料庫升級：src/schema.sql 是最新的完整結構，改資料表就在 migrations/ 新增一個「NNN_說明.sql」（只增不改），同時改 schema.sql。
// 已經套過的記在 schema_migrations 表。
// - 全新的站：直接用 schema.sql 建表，現有升級全部標成「已套過」（schema.sql 已經包含它們）
// - 舊站：照編號套還沒套過的，最後再跑一次 schema.sql 補上觸發器、view 和索引
// 整個在一個交易裡：失敗就全部回復並丟出 MigrationError，不帶著壞資料啟動。同時啟動兩個程式時，第二個等第一個做完
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATION_RE = /^(\d{3,})_[a-z0-9_-]+\.sql$/;
const TRACK_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  name TEXT COLLATE "C" PRIMARY KEY,
  applied_at TEXT COLLATE "C" NOT NULL
)`;
const LOCK_ID = 4_236_900;
export class MigrationError extends Error { name = 'MigrationError'; }

// 讀 migrations/ 底下的升級檔（照編號排）；檔名不合規則或編號重複就停
export function listMigrations(dir) {
  if (!fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const seen = new Map();
  return names.map(name => {
    const m = MIGRATION_RE.exec(name);
    if (!m) throw new MigrationError(`升級檔名稱不對：migrations/${name}（要像 001_add_column.sql：三位數編號、底線、英文小寫說明）`);
    if (seen.has(m[1])) throw new MigrationError(`升級檔編號重複：migrations/${seen.get(m[1])} 和 migrations/${name}`);
    seen.set(m[1], name);
    return { name, sql: fs.readFileSync(path.join(dir, name), 'utf8') };
  });
}

// 目前版本＝套過的最大編號（沒有＝0，就是 1.0 的結構）
export const versionOf = names => names.reduce((v, n) => Math.max(v, Number(MIGRATION_RE.exec(n)?.[1] || 0)), 0);

// 純函式：決定要做什麼。fresh＝資料庫還沒有任何表；applied＝已套過的檔名；files＝程式附的升級檔
export function planMigrations({ fresh, applied = [], files = [] }) {
  if (fresh) return { fresh: true, apply: [], mark: files.map(f => f.name), unknown: [] };
  const have = new Set(files.map(f => f.name)), done = new Set(applied);
  return { fresh: false, apply: files.filter(f => !done.has(f.name)), mark: [], unknown: applied.filter(n => !have.has(n)) };
}

/** schema：schema.sql 的內容；dir：升級檔資料夾。回傳 { fresh, applied, version } */
export async function migratePg(pool, { schema, dir }) {
  const now = new Date().toISOString();
  let c = null, current = null;
  try {
    c = await pool.connect();
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    const fresh = !(await c.query("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'participants'")).rowCount;
    await c.query(TRACK_SQL);
    const applied = (await c.query('SELECT name FROM schema_migrations')).rows.map(r => r.name);
    const plan = planMigrations({ fresh, applied, files: listMigrations(dir) });
    if (plan.unknown.length) throw new MigrationError(`資料庫已經套過這版程式沒有的升級（${plan.unknown.join('、')}）：可能是用比較舊的程式開了新版的資料庫。請換回新版程式再啟動，或從備份還原。`);
    const done = name => c.query('INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [name, now]);
    for (const f of plan.apply) {
      current = `migrations/${f.name}`;
      await c.query(f.sql);
      await done(f.name);
    }
    current = '建立資料表';
    await c.query(schema);
    for (const name of plan.mark) await done(name);
    await c.query('COMMIT');
    const names = plan.apply.map(f => f.name);
    return { fresh, applied: names, version: versionOf([...applied, ...plan.mark, ...names]) };
  } catch (e) {
    await c?.query('ROLLBACK').catch(() => {});
    if (e instanceof MigrationError) throw e;
    throw new MigrationError(current === null ? `連不上 Postgres 或沒有權限建表：${e.message}`
      : `資料庫升級失敗：${current}：${e.message}。已經整個回復，資料庫停在上一版；修好之前不要啟動（請把這段訊息附在問題回報）。`);
  } finally { c?.release(); }
}
