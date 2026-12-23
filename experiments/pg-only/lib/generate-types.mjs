// Option A: row types from the PostgreSQL catalog instead of node:sqlite. Prints how the result differs from today's src/db-tables.ts.
import fs from 'node:fs'; import path from 'node:path'; import { nativeDb, ROOT, VERSIONS, check, results, save } from './lab.mjs';
const TYPES = { text: 'string', bigint: 'number', bytea: 'Uint8Array' };
async function typesOf(all) {
  let text = 'export interface Tables {\n', table;
  for (const c of await all("SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, NULL) AS type, a.attnotnull AS required FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'rowid' ORDER BY c.relname COLLATE \"C\", a.attnum")) {
    if (!TYPES[c.type]) throw new Error(`${c.t}.${c.c}: unknown type ${c.type}`);
    if (c.t !== table) { text += `${table ? '  };\n' : ''}  ${c.t}: {\n`; table = c.t; }
    text += `    ${c.c}: ${TYPES[c.type]}${c.required ? '' : ' | null'};\n`;
  }
  return text + '  };\n}\n';
}
const strip = s => s.split('\n').filter(l => !/^\/\//.test(l)).map(l => l.replace('Uint8Array | ArrayBuffer | number[]', 'Uint8Array')), today = strip(fs.readFileSync(path.join(ROOT, 'src/db-tables.ts'), 'utf8'));
for (const v of VERSIONS) { const db = await nativeDb(v); await check(v, 'types from the PostgreSQL catalog = src/db-tables.ts (apart from schema_migrations and the three BLOB types)', async () => { const now = strip((await typesOf(db.all)).replace(/  schema_migrations: \{[\s\S]*?\n  \};\n/, '')); const a = now.filter(l => !today.includes(l)), b = today.filter(l => !now.includes(l)); if (now.join('\n') !== today.join('\n')) throw new Error(`${now.length}/${today.length} lines, only new: ${a.slice(0, 5)}, only today: ${b.slice(0, 5)}`); return `${now.length} lines`; }); await db.close(); }
save('types.json', results);
