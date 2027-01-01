// 資料庫升級：src/schema.sql 是最新的完整結構，改資料表就在 migrations/ 新增一個「NNN_說明.sql」（只增不改），同時改 schema.sql。
// 已經套過的記在 schema_migrations 表。
// - 起點是 2.1.1 的結構（052）。沒被 2.1.1 開過的舊站不升級，請使用者先用 2.1.1 啟動一次
// - 全新的站：直接用 schema.sql 建表，現有升級全部標成「已套過」（schema.sql 已經包含它們）
// - 舊站：照編號套還沒套過的，最後再跑一次 schema.sql 補上觸發器、view 和索引
// 整個在一個交易裡：失敗就全部回復並丟出 MigrationError，不帶著壞資料啟動。同時啟動兩個程式時，第二個等第一個做完
import fs from "node:fs";
import path from "node:path";
import type { Connection, Pool } from "../request-transaction.ts";

/** 2.1.1 的最後一個升級。它和更早的都已經併進 schema.sql，不再附檔案 */
export const BASELINE = "052_card_order.sql";
const OLDEST_PG = 17;
export const MIGRATION_RE = /^(\d{3,})_[a-z0-9_-]+\.sql$/;
const TRACK_SQL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  name TEXT COLLATE "C" PRIMARY KEY,
  applied_at TEXT COLLATE "C" NOT NULL
)`;
const LOCK_ID = 4_236_900;
export class MigrationError extends Error {
  name = "MigrationError";
}

interface Migration {
  name: string;
  sql: string;
}

/** 讀 migrations/ 底下的升級檔（照編號排）；檔名不合規則或編號重複就停 */
export function listMigrations(dir: string): Migration[] {
  if (!fs.existsSync(dir)) return [];
  const names = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const seen = new Map<string, string>();
  return names.map((name) => {
    const number = MIGRATION_RE.exec(name)?.[1];
    if (!number)
      throw new MigrationError(
        `升級檔名稱不對：migrations/${name}（要像 001_add_column.sql：三位數編號、底線、英文小寫說明）`,
      );
    if (seen.has(number))
      throw new MigrationError(
        `升級檔編號重複：migrations/${seen.get(number)} 和 migrations/${name}`,
      );
    seen.set(number, name);
    return { name, sql: fs.readFileSync(path.join(dir, name), "utf8") };
  });
}

/** 目前版本＝套過的最大編號 */
export const versionOf = (names: string[]) =>
  names.reduce(
    (version, name) =>
      Math.max(version, Number(MIGRATION_RE.exec(name)?.[1] || 0)),
    0,
  );

/** 純函式：決定要做什麼。fresh＝資料庫還沒有任何表；applied＝已套過的檔名；files＝程式附的升級檔 */
export function planMigrations({
  fresh,
  applied = [],
  files = [],
}: {
  fresh: boolean;
  applied?: string[];
  files?: Migration[];
}) {
  if (fresh)
    return {
      fresh: true,
      apply: [],
      mark: [BASELINE, ...files.map(({ name }) => name)],
      unknown: [],
    };
  if (!applied.includes(BASELINE))
    throw new MigrationError(
      "這個資料庫是 2.1.1 以前的版本建的。請先用 2.1.1 啟動一次，讓它升級完，再換成這一版。資料庫沒有被動過。",
    );
  const have = new Set(files.map(({ name }) => name));
  const done = new Set(applied);
  return {
    fresh: false,
    apply: files.filter(({ name }) => !done.has(name)),
    mark: [],
    unknown: applied.filter((name) => name > BASELINE && !have.has(name)),
  };
}

/** schema：schema.sql 的內容；dir：升級檔資料夾 */
export async function migratePg(
  pool: Pick<Pool, "connect">,
  { schema, dir }: { schema: string; dir: string },
) {
  const now = new Date().toISOString();
  let client: Connection | null = null;
  /** 正在做哪一步，寫進錯誤訊息；null 是還沒開始改 */
  let current: string | null = null;
  try {
    const connection = (client = await pool.connect());
    const { rows } = await connection.query("SHOW server_version_num");
    const version = Number(rows[0].server_version_num);
    if (version < OLDEST_PG * 10_000)
      throw new MigrationError(
        `PostgreSQL ${Math.floor(version / 10_000)} 太舊，這一版需要 ${OLDEST_PG} 以上。資料庫沒有被動過；升級步驟見 docs/postgresql.md。`,
      );
    await connection.query("BEGIN");
    await connection.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    const fresh = !(
      await connection.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = 'participants'",
      )
    ).rowCount;
    await connection.query(TRACK_SQL);
    const applied = (
      await connection.query("SELECT name FROM schema_migrations")
    ).rows.map(({ name }) => String(name));
    const plan = planMigrations({
      fresh,
      applied,
      files: listMigrations(dir),
    });
    if (plan.unknown.length)
      throw new MigrationError(
        `資料庫已經套過這版程式沒有的升級（${plan.unknown.join("、")}）：可能是用比較舊的程式開了新版的資料庫。請換回新版程式再啟動，或從備份還原。`,
      );
    const done = (name: string) =>
      connection.query(
        "INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [name, now],
      );
    for (const { name, sql } of plan.apply) {
      current = `migrations/${name}`;
      await connection.query(sql);
      await done(name);
    }
    current = "建立資料表";
    await connection.query(schema);
    for (const name of plan.mark) await done(name);
    await connection.query("COMMIT");
    const names = plan.apply.map(({ name }) => name);
    return {
      fresh,
      applied: names,
      version: versionOf([...applied, ...plan.mark, ...names]),
    };
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {});
    if (error instanceof MigrationError) throw error;
    const { message } = error as Error;
    throw new MigrationError(
      current === null
        ? `連不上 Postgres 或沒有權限建表：${message}`
        : `資料庫升級失敗：${current}：${message}。已經整個回復，資料庫停在上一版；修好之前不要啟動（請把這段訊息附在問題回報）。`,
    );
  } finally {
    client?.release();
  }
}
