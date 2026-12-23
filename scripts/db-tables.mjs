// 從 src/schema.sql 產生每張表的 TypeScript 型別（src/db-tables.ts）。改了 schema.sql 就重跑一次。要有測試用的 Postgres（AIGILE_TEST_PG_URL）
//   node scripts/db-tables.mjs          重新產生
//   node scripts/db-tables.mjs --check  只檢查，跟 schema.sql 不一致就失敗（npm run server:check 會跑）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptySchema } from './test-db.js';

// Postgres 的型別 → 讀出來的值（見 src/db-pg.js 的 types）
const TYPES = { text: 'string', bigint: 'number', bytea: 'Uint8Array' };
const file = new URL('../src/db-tables.ts', import.meta.url);

const { pool, rows, schema } = await emptySchema(path.join(os.tmpdir(), `aigile-db-tables-${process.pid}`));
let columns;
try {
  await pool.query(fs.readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
  // rowid 是內部流水號，查詢結果不會帶出來。view 的欄位 Postgres 一律記成可能是 NULL
  columns = await rows(`SELECT c.relname AS "table", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND a.attname <> 'rowid'
    ORDER BY c.relname COLLATE "C", a.attnum`);
} finally {
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
}

let text = '// 由 scripts/db-tables.mjs 從 schema.sql 產生，不要手改\nexport interface Tables {\n';
for (const [table, list] of Map.groupBy(columns, column => column.table)) {
  text += `  ${table}: {\n`;
  for (const { name, type, required } of list) {
    if (!TYPES[type]) throw new Error(`${table}.${name}：不認得的欄位型別「${type}」，請補在 scripts/db-tables.mjs 的 TYPES`);
    text += `    ${name}: ${TYPES[type]}${required ? '' : ' | null'};\n`;
  }
  text += '  };\n';
}
text += '}\n';

if (!process.argv.includes('--check')) fs.writeFileSync(file, text);
else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
  console.error('src/db-tables.ts 跟 src/schema.sql 不一致：請執行 node scripts/db-tables.mjs，再一起提交');
  process.exitCode = 1;
}
