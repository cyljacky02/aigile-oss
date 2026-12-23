// Row types from src/schema.sql, read back from an in-memory node:sqlite database. Used by alternatives B and D.
//   node shared/generate-types.mjs           write shared/tables.ts
//   node shared/generate-types.mjs --check   fail when tables.ts no longer matches schema.sql
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
db.exec(fs.readFileSync(new URL('../../../src/schema.sql', import.meta.url), 'utf8'));
const TYPES = { TEXT: 'string', INTEGER: 'number', BIGINT: 'number', BLOB: 'Uint8Array' };
const tables = [], optional = [];
for (const { name, type } of db.prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
  const columns = db.prepare(`PRAGMA table_info(${name})`).all();
  const nullable = c => type === 'table' && !c.notnull && !c.pk;
  tables.push(`  ${name}: {\n${columns.map(c => `    ${c.name}: ${TYPES[c.type || 'TEXT']}${nullable(c) ? ' | null' : ''};`).join('\n')}\n  };`);
  const omit = columns.filter(c => c.dflt_value !== null || nullable(c) || (c.pk && c.type === 'INTEGER' && columns.filter(x => x.pk).length === 1)).map(c => `"${c.name}"`);
  optional.push(`  ${name}: ${omit.join(' | ') || 'never'};`);
}
const text = `// Generated from src/schema.sql by generate-types.mjs. Do not edit.\nexport interface Tables {\n${tables.join('\n')}\n}\n/** Columns an INSERT may leave out. */\nexport interface Optional {\n${optional.join('\n')}\n}\n`;
const file = new URL('./tables.ts', import.meta.url);
if (process.argv.includes('--check')) {
  if (fs.readFileSync(file, 'utf8') !== text) { console.error('tables.ts does not match src/schema.sql: run node shared/generate-types.mjs'); process.exit(1); }
} else fs.writeFileSync(file, text);
