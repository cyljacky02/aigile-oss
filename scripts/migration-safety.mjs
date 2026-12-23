// 檢查升級檔有沒有弄丟或弄亂資料：每張表先放兩列彼此有關聯的資料，升級前後逐欄比對（migration-safety-test、worker-smoke 共用）。
// 欄位和外鍵一律從 node:sqlite 讀，因為 schema.sql 是照 SQLite 寫的；產生的是純 SQL 文字，三種資料庫都能跑
const text = value => `'${value.replaceAll("'", "''")}'`;
const list = columns => columns.map(column => `"${column}"`).join(', ');
const CHECKED = { 'card_attachments.human_only': '1', 'card_links.kind': text('related') }; // 有 CHECK 的欄位只收這些值

/** 目前的表、欄位和外鍵；被參照的表排前面 */
export function describe(sqlite) {
  const names = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name").all().map(row => row.name);
  const tables = new Map();
  const visit = name => {
    if (tables.has(name)) return;
    const parents = new Map(sqlite.prepare('SELECT "from", "table", "to" FROM pragma_foreign_key_list(?)').all(name).map(key => [key.from, key]));
    for (const { table } of parents.values()) if (table !== name) visit(table);
    tables.set(name, { columns: sqlite.prepare('SELECT name, type FROM pragma_table_info(?)').all(name), parents });
  };
  names.forEach(visit);
  return tables;
}

/**
 * 還沒放過資料的表各放兩列。每一欄都有值，值就是自己的欄位名稱或不重複的數字，所以欄位對調也看得出來。
 * seeded 記住放過什麼（表 → 兩列的 SQL 值），下一次呼叫接著用。
 */
export function seed(tables, seeded) {
  const statements = [];
  for (const [table, { columns, parents }] of tables) {
    if (seeded.has(table)) continue;
    const rows = [1, 2].map(number => Object.fromEntries(columns.map(({ name, type }, index) => {
      const key = `${table}.${name}`, parent = parents.get(name);
      if (parent) return [name, parent.table === table ? 'NULL' : seeded.get(parent.table)[number - 1][parent.to]];
      if (CHECKED[key]) return [name, CHECKED[key]];
      if (type === 'BLOB') return [name, `X'0${number}ff'`];
      return [name, type === 'TEXT' ? text(JSON.stringify(`${key}.${number}`)) : String((seeded.size + 1) * 1000 + index * 10 + number)]; // 文字用 JSON 字串，升級檔拿去 json_extract 也不會壞
    })));
    seeded.set(table, rows);
    for (const row of rows) statements.push(`INSERT INTO "${table}" (${list(Object.keys(row))}) VALUES (${Object.values(row).join(', ')})`);
    for (const [name, parent] of parents) if (parent.table === table) statements.push(`UPDATE "${table}" SET "${name}" = ${rows[0][parent.to]} WHERE "${parent.to}" = ${rows[1][parent.to]}`); // 第 2 列指向第 1 列
  }
  return statements;
}

/** 讀出每張表的內容，給 damage 比對。all(sql) → 資料列 */
export async function snapshot(tables, all) {
  const result = new Map();
  for (const [table, { columns }] of tables) result.set(table, await all(`SELECT ${list(columns.map(({ name }) => name))} FROM "${table}"`));
  return result;
}

/** 升級後少了什麼、變了什麼。intended：這個升級檔本來就要改的表 */
export function damage(before, after, intended = []) {
  const problems = [];
  for (const [table, rows] of before) {
    if (intended.includes(table)) continue;
    const now = after.get(table);
    if (!now) { problems.push(`${table}：整張表不見了`); continue; }
    if (now.length !== rows.length) { problems.push(`${table}：${rows.length} 列變成 ${now.length} 列`); continue; }
    const columns = Object.keys(rows[0] ?? {}), gone = columns.filter(column => !(column in (now[0] ?? {})));
    if (gone.length) problems.push(`${table}：少了欄位 ${gone.join('、')}`);
    for (const column of columns.filter(name => !gone.includes(name))) {
      // 逐欄比、不管列的順序；兩列的值在每一欄都不同，所以錯位也會被抓到
      const values = source => source.map(row => JSON.stringify(row[column], (_, value) => (ArrayBuffer.isView(value) ? [...value] : value))).sort().join();
      if (values(now) !== values(rows)) problems.push(`${table}.${column}：值變了`);
    }
  }
  return problems;
}
