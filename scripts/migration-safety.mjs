// 檢查升級檔有沒有弄丟或弄亂資料：每張表先放幾列資料，升級前後比對（migration-safety-test 用）。
// release-upgrade-check 也用 describe 和 seed 在舊版的 SQLite 站放資料
export const RELEASED = '051_access_grants.sql'; // 2.1.0 的最後一個升級，legacy-sqlite/postgres-v2.1.0.sql 是當時的結構

const text = value => `'${value.replaceAll("'", "''")}'`;
const list = columns => columns.map(column => `"${column}"`).join(', ');
// 必填又沒有預設值的狀態欄位：放程式真的會用的值，升級檔寫 WHERE kind = 'ai' 才會動到測試資料。有 CHECK (欄位 IN (…)) 的自動照著放。
// 升級檔用別的值當條件（例如 state = 'failed'）時，測試資料裡沒有那種列，要補在這裡或另外寫測試
const REAL = {
  'participants.kind': ['human', 'ai'], 'suggestions.kind': ['create', 'status'], 'skills.status': ['published', 'pending'], 'access_grants.role': ['admin', 'member'],
  'kb_pages.kind': ['source', 'topic'], 'kb_pages.status': ['published', 'stale'], 'card_reviews.ev': ['request', 'pass'], 'card_steps.status': ['done', 'pending'],
  'launcher_jobs.status': ['opened', 'pending'], 'flow_runs.kind': ['notify', 'api'], 'flow_runs.state': ['queued', 'ok'], 'flow_deliveries.state': ['queued', 'ok'],
};

/** Postgres 目前的表、欄位和外鍵；被參照的表排前面。rows(sql) → 資料列 */
export async function describePg(rows) {
  const here = 'current_schema()::regnamespace';
  const columns = await rows(`SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, NULL) AS type, a.attidentity = 'a' AS generated,
      NOT a.attnotnull OR a.atthasdef AS optional, EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND a.attnum = ANY (i.indkey)) AS "unique"
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = ${here} AND c.relkind = 'r' AND c.relname <> 'schema_migrations' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`);
  const constraints = await rows(`SELECT conrelid::regclass::text AS "table", contype AS type, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = ${here}`);
  const all = new Map();
  for (const { table, ...column } of columns) {
    if (!all.has(table)) all.set(table, { columns: [], parents: new Map() });
    all.get(table).columns.push({ ...column, values: REAL[`${table}.${column.name}`]?.map(text) });
  }
  for (const { table, type, definition } of constraints) {
    const parent = type === 'f' && /^FOREIGN KEY \((\w+)\) REFERENCES (\w+)\((\w+)\)/.exec(definition);
    if (parent) all.get(table).parents.set(parent[1], { table: parent[2], to: parent[3] });
    const allowed = type === 'c' && /\((\w+) = ANY \(ARRAY\[(.*?)\]\)/.exec(definition);
    if (allowed) all.get(table).columns.find(column => column.name === allowed[1]).values = allowed[2].split(', ');
  }
  return parentsFirst(all);
}

/** SQLite 的同一份資料 */
export function describe(sqlite) {
  const found = sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name").all();
  const all = new Map(found.map(({ name, sql }) => {
    const columns = sqlite.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all(name);
    const unique = new Set(sqlite.prepare('SELECT c.name FROM pragma_index_list(?) i, pragma_index_info(i.name) c WHERE i."unique" = 1').all(name).map(column => column.name));
    const allowed = Object.fromEntries([...sql.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)/gi)].map(([, column, values]) => [column, values.split(',').map(value => value.trim())]));
    return [name, {
      columns: columns.map(column => ({
        ...column,
        unique: unique.has(column.name) || column.pk > 0,
        optional: column.dflt_value !== null || (!column.notnull && !column.pk),
        values: allowed[column.name] ?? REAL[`${name}.${column.name}`]?.map(text),
      })),
      parents: new Map(sqlite.prepare('SELECT "from", "table", "to" FROM pragma_foreign_key_list(?)').all(name).map(key => [key.from, key])),
    }];
  }));
  for (const { parents } of all.values()) for (const parent of parents.values()) parent.to ??= all.get(parent.table).columns.find(column => column.pk).name; // REFERENCES cards 沒寫欄位＝主鍵
  return parentsFirst(all);
}

function parentsFirst(all) {
  const tables = new Map();
  const visit = name => {
    if (tables.has(name)) return;
    for (const { table } of all.get(name).parents.values()) if (table !== name) visit(table);
    tables.set(name, all.get(name));
  };
  for (const name of all.keys()) visit(name);
  return tables;
}

// 測試資料的值。文字用 JSON 字串，升級檔拿去當 JSON 讀也不會壞。升級檔用了新的型別就補在這裡
const json = (name, row) => text(JSON.stringify(`${name}.${row}`)), number = (name, row, base) => String(base + row);
const VALUES = {
  TEXT: json, INTEGER: number, BIGINT: number, BLOB: (name, row) => `X'0${row}ff'`,
  text: json, bigint: number, bytea: (name, row) => `'\\x0${row}ff'`,
};

/**
 * 還沒放過資料的表各放四列。seeded 記住放過什麼（表 → 各列的 SQL 值），下一次呼叫接著用。
 * 第 1、2 列：每一欄都有值，而且各欄不同，欄位對調才看得出來。
 * 第 3、4 列：只填必填的，其他是 NULL 或預設值；不必唯一的欄位兩列相同。加 NOT NULL、加唯一索引、依預設狀態刪改時會碰到。
 */
export function seed(tables, seeded) {
  const statements = [];
  for (const [table, { columns, parents }] of tables) {
    if (seeded.has(table)) continue;
    const value = (column, index, row) => {
      const same = row > 2 && !column.unique ? 3 : row, parent = parents.get(column.name);
      if (parent) return parent.table === table ? 'NULL' : seeded.get(parent.table)[row - 1][parent.to];
      if (column.values) return column.values[(same - 1) % column.values.length];
      if (!VALUES[column.type]) throw new Error(`${table}.${column.name}：不認得的欄位型別「${column.type}」，請補在 scripts/migration-safety.mjs 的 VALUES`);
      if (/^text/i.test(column.type) && /_at$/.test(column.name)) return text(`2026-01-0${same}T00:00:${String(index % 60).padStart(2, '0')}.000Z`); // 升級檔會拿時間欄位計算（052）
      return VALUES[column.type](`${table}.${column.name}`, same, (seeded.size + 1) * 1000 + index * 10);
    };
    const rows = [1, 2, 3, 4].map(row => Object.fromEntries(columns.flatMap((column, index) => (column.generated || (row > 2 && column.optional) ? [] : [[column.name, value(column, index, row)]]))));
    seeded.set(table, rows);
    for (const row of rows) statements.push(`INSERT INTO "${table}" (${list(Object.keys(row))}) VALUES (${Object.values(row).join(', ')})`);
    for (const [name, parent] of parents) if (parent.table === table) statements.push(`UPDATE "${table}" SET "${name}" = ${rows[0][parent.to]} WHERE "${parent.to}" = ${rows[1][parent.to]}`); // 第 2 列指向第 1 列
  }
  return statements;
}

/** 讀出每張表的內容，給 damage 比對。all(sql) → 資料列 */
export async function snapshot(tables, all) {
  const result = new Map();
  for (const [table, { columns }] of tables) result.set(table, { columns: columns.map(({ name }) => name), rows: await all(`SELECT ${list(columns.map(({ name }) => name))} FROM "${table}"`) });
  return result;
}

/** 升級後少了什麼、變了什麼，每項一行；沒事就是空的 */
export function damage(before, after) {
  const problems = [];
  const plain = value => JSON.stringify(value, (_, inner) => (ArrayBuffer.isView(inner) ? [...inner] : inner));
  for (const [table, old] of before) {
    const now = after.get(table);
    if (!now) { problems.push(`${table}：整張表不見了`); continue; }
    const kept = old.columns.filter(column => now.columns.includes(column));
    for (const column of old.columns) if (!kept.includes(column)) problems.push(`${table}.${column}：欄位不見了`);
    if (now.rows.length === old.rows.length) {
      const values = (rows, column) => rows.map(row => plain(row[column])).sort().join();
      for (const column of kept) if (values(now.rows, column) !== values(old.rows, column)) problems.push(`${table}.${column}：值變了`);
      continue;
    }
    problems.push(`${table}：${old.rows.length} 列變成 ${now.rows.length} 列`);
    const whole = rows => rows.map(row => plain(kept.map(column => row[column])));
    const [fewer, more] = now.rows.length < old.rows.length ? [whole(now.rows), whole(old.rows)] : [whole(old.rows), whole(now.rows)];
    if (fewer.some(row => !more.includes(row))) problems.push(`${table}：留下的列也變了`);
  }
  return problems;
}
