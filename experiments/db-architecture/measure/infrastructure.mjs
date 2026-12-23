// Lines of database infrastructure: what exists, what each alternative adds, what it could remove at the end.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HERE, ROOT } from '../lib/lab.mjs';
import { queryToPg } from '../../../src/sql-pg.js';

const code = f => fs.readFileSync(f, 'utf8').split('\n').filter(l => l.trim() && !/^\s*(\/\/|--|\*|\/\*)/.test(l)).length;
const count = (base, list) => Object.fromEntries(list.map(f => [f, code(path.join(base, f))]));
const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
const now = {
  adapters: count(ROOT, ['src/db-node.js', 'src/db-d1.js', 'src/db-pg.js', 'src/db-pg-core.js', 'src/db-pg-hyperdrive.js']), translation: count(ROOT, ['src/sql-pg.js']),
  migrations: count(ROOT, ['src/migrations.js', 'scripts/migrate.js', 'scripts/migrate-pg.js']), restoreLock: count(ROOT, ['src/restore-write-guard.js', 'src/workspace-write-node.js']), pgTriggers: count(ROOT, ['src/flow-delivery-pg.sql']),
};
const total = sum(Object.fromEntries(Object.entries(now).map(([k, v]) => [k, sum(v)])));
const added = {
  D: count(HERE, ['shared/generate-types.mjs']), B: count(HERE, ['shared/generate-types.mjs']),
  C: count(HERE, ['c-drizzle-one-schema/wiring.ts', 'a-drizzle/build-schema.mjs']), A: count(HERE, ['a-drizzle/native.ts', 'a-drizzle/shared.ts', 'a-drizzle/native-node.ts', 'a-drizzle/native-d1.ts', 'a-drizzle/native-pg.ts', 'a-drizzle/build-schema.mjs']),
};
const generated = { D: count(HERE, ['shared/tables.ts']), B: count(HERE, ['shared/tables.ts']), C: count(HERE, ['a-drizzle/schema.sqlite.ts']), A: count(HERE, ['a-drizzle/schema.sqlite.ts', 'a-drizzle/schema.pg.ts']) };
const slices = { D: count(HERE, ['d-control/queries.ts']), B: count(HERE, ['b-kysely/queries.ts']), 'A and C': count(HERE, ['a-drizzle/queries.ts']) };
const files = spawnSync('git', ['ls-files', 'src'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim().split('\n').filter(f => /\.(js|ts)$/.test(f));
const calls = files.map(f => [f, (fs.readFileSync(path.join(ROOT, f), 'utf8').match(/\b(SELECT|INSERT INTO|INSERT OR IGNORE INTO|UPDATE [a-z_]+ SET|DELETE FROM)\b/g) || []).length]).filter(([, n]) => n);
// The most that native PostgreSQL SQL could ever remove: the query half of sql-pg.js and its cache. The DDL half is needed while old sites can still upgrade.
const lines = (file, from, to) => { const s = fs.readFileSync(path.join(ROOT, file), 'utf8'), a = s.indexOf(from), b = s.indexOf(to, a); if (a < 0 || b < 0) throw new Error('infrastructure: ' + from); return s.slice(a, b).split('\n').filter(l => l.trim() && !/^\s*\/\//.test(l)).length; };
const removable = { 'sql-pg.js queries': lines('src/sql-pg.js', 'const pragmaInfo', '// 建表'), 'db-pg-core.js translate and cache': lines('src/db-pg-core.js', 'const cache = new Map()', 'const clean =') };
const out = { linesOfCode: { now, total }, removableOnlyWhenNoSqliteSqlIsLeft: removable, added, generated, slices, sqlKeywordsInSourceIncludingSubqueries: { files: calls.length, statements: calls.reduce((n, [, x]) => n + x, 0) } };

const dir = path.join(HERE, '.tmp/sql');
if (fs.existsSync(dir)) {
  const seen = new Map(); for (const f of fs.readdirSync(dir)) for (const [sql, n] of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) seen.set(sql, (seen.get(sql) || 0) + n);
  const rules = { 'json_each': /\bjson_each\s*\(/i, 'json_extract': /\bjson_extract\s*\(/i, 'LIKE (case-insensitive)': /\bLIKE\b/i, 'INSERT OR IGNORE': /\bINSERT\s+OR\s+IGNORE\b/i, 'instr': /\binstr\(/i, 'json_valid': /\bjson_valid\(/i, 'index hint +column': /\b(AND|OR|WHERE|ON)\s+\+[A-Za-z_]/i, 'CAST AS INTEGER': /\bAS\s+INTEGER\s*\)/i, 'PRAGMA': /^\s*PRAGMA/i };
  const all = [...seen.keys()], needs = sql => Object.values(rules).some(r => r.test(sql));
  out.runtimeSql = { distinct: all.length, onlyPlaceholders: all.filter(s => !needs(s)).length, needTranslation: all.filter(needs).length, perRule: Object.fromEntries(Object.entries(rules).map(([k, r]) => [k, all.filter(s => r.test(s)).length])), returning: all.filter(s => /\bRETURNING\b/i.test(s)).length, writes: all.filter(s => /^\s*(INSERT|UPDATE|DELETE)/i.test(s)).length, translatorThrows: all.filter(s => { try { queryToPg(s); return false; } catch { return true; } }).length };
}
fs.mkdirSync(path.join(HERE, 'results'), { recursive: true });
fs.writeFileSync(path.join(HERE, 'results/infrastructure.json'), JSON.stringify(out, null, 1) + '\n');
console.log(JSON.stringify(out, null, 1));
