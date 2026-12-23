// 從 src/schema.sql 產生每張表的 TypeScript 型別（src/db-tables.ts）。改了 schema.sql 就重跑一次
//   node scripts/db-tables.mjs          重新產生
//   node scripts/db-tables.mjs --check  只檢查，跟 schema.sql 不一致就失敗（npm run server:check 會跑）
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// 三種資料庫讀出來的值。BLOB：Node 與 Postgres 是 Uint8Array，D1 是一般陣列
const TYPES = { TEXT: 'string', INTEGER: 'number', BIGINT: 'number', BLOB: 'Uint8Array | ArrayBuffer | number[]' };
const file = new URL('../src/db-tables.ts', import.meta.url);

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
let text = '// 由 scripts/db-tables.mjs 從 schema.sql 產生，不要手改\nexport interface Tables {\n';
for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
  text += `  ${table.name}: {\n`;
  for (const column of db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?)').all(table.name)) {
    const type = TYPES[column.type];
    if (!type) throw new Error(`${table.name}.${column.name}：不認得的欄位型別「${column.type}」，請補在 scripts/db-tables.mjs 的 TYPES`);
    // SQLite 不記錄 view 的欄位會不會是 NULL，所以 view 一律當成可能是
    text += `    ${column.name}: ${type}${column.notnull || column.pk ? '' : ' | null'};\n`;
  }
  text += '  };\n';
}
text += '}\n';

if (!process.argv.includes('--check')) fs.writeFileSync(file, text);
else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
  console.error('src/db-tables.ts 跟 src/schema.sql 不一致：請執行 node scripts/db-tables.mjs，再一起提交');
  process.exitCode = 1;
}
