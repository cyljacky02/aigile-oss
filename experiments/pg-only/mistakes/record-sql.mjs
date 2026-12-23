// node --import …/record-sql.mjs: writes every distinct SQL text to EVAL_SQL_DIR the moment it first runs, so a test that kills its server loses nothing.
import fs from 'node:fs'; import path from 'node:path'; import { registerHooks } from 'node:module'; import { fileURLToPath } from 'node:url';
const file = path.join(process.env.EVAL_SQL_DIR, process.pid + '.jsonl'), seen = new Set();
globalThis[Symbol.for('evalpg.sql')] = sql => { if (!seen.has(sql)) { seen.add(sql); fs.appendFileSync(file, JSON.stringify(sql) + '\n'); } };
registerHooks({ load(url, context, next) {
  if (!url.endsWith('/src/db-node.js')) return next(url, context); const source = fs.readFileSync(fileURLToPath(url), 'utf8'), at = 'const check = sql => '; if (source.split(at).length !== 2) throw new Error('record-sql: db-node.js changed');
  return { format: 'module', shortCircuit: true, source: source.replace(at, () => "const check = sql => (globalThis[Symbol.for('evalpg.sql')](sql), 0) || ") };
} });
