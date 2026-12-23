// node --import: records every distinct SQL text the application runs (EVAL_SQL_DIR), to see how much of it needs translation.
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const dir = process.env.EVAL_SQL_DIR, seen = new Map();
globalThis[Symbol.for('aigile.evalSql')] = sql => seen.set(sql, (seen.get(sql) || 0) + 1);
registerHooks({ load(url, context, next) {
  if (!url.endsWith('/src/db-node.js')) return next(url, context);
  const source = fs.readFileSync(fileURLToPath(url), 'utf8'), at = 'const check = sql => ';
  if (source.split(at).length !== 2) throw new Error('collect-sql: db-node.js changed');
  return { format: 'module', shortCircuit: true, source: source.replace(at, () => "const check = sql => (globalThis[Symbol.for('aigile.evalSql')](sql), 0) || ") };
} });
const save = () => { if (seen.size) fs.writeFileSync(path.join(dir, `${process.pid}-${Date.now()}.json`), JSON.stringify([...seen])); seen.clear(); };
process.on('exit', save);
// Save, then let the signal end the process as it would have without this file
for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => { save(); if (!process.listenerCount(s)) process.kill(process.pid, s); });
