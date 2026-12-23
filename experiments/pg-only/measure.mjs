// Experiment 6 and the sizes of experiment 2. Lines of code: no blank lines, no comment-only lines.
import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript'; import prettier from '../../node_modules/prettier/index.mjs'; import { HERE, ROOT, code, save } from './lib/lab.mjs';
const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8'), own = f => fs.readFileSync(path.join(HERE, f), 'utf8'), lines = f => code(src(f));
// The experiment is written in long lines, so its own JavaScript is counted the way prettier would lay it out in src/
const pretty = {}; for (const f of ['lib/pg-db.mjs', 'migrations/native-runner.mjs', 'lib/generate-types.mjs', 'mistakes/check-pg.mjs', 'drizzle/build-schema.mjs', 'migrations/drizzle-safe.mjs', 'guards/pool-guard.mjs']) pretty[f] = await prettier.format(own(f), { parser: 'babel' });
const mine = f => code(pretty[f] ?? own(f)), prototype = async f => code(await prettier.format(src('experiments/db-architecture/sql-check/' + f), { parser: 'babel' }));
const part = (f, from, to) => { const s = src(f), a = s.indexOf(from), b = to ? s.indexOf(to, a) : s.length; if (a < 0 || b < 0) throw new Error(`${f}: ${from}`); return code(s.slice(a, b)); };
// ---- removed by dropping SQLite, D1, Workers and the translator: the same for A, B and C, no library gets credit
const retirement = {
  'src/db-node.js': lines('src/db-node.js'), 'src/db-d1.js': lines('src/db-d1.js'), 'src/db-pg-hyperdrive.js': lines('src/db-pg-hyperdrive.js'), 'src/sql-pg.js (translator)': lines('src/sql-pg.js'), 'scripts/migrate.js (D1)': lines('scripts/migrate.js'), 'scripts/migrate-pg.js (before a Worker deploy)': lines('scripts/migrate-pg.js'), 'scripts/d1-to-pg.js': lines('scripts/d1-to-pg.js'),
  'src/migrations.js migrateNode()': part('src/migrations.js', 'const unknownMsg', null), 'src/db-pg-core.js translate, toQuery': part('src/db-pg-core.js', '// 轉好的 SQL 放快取', 'const clean ='), 'src/schema.sql SQLite triggers': part('src/schema.sql', '-- BEGIN SQLITE DELIVERY', '-- END SQLITE DELIVERY'),
};
// ---- what is left, file by file, and what each option does with it
const adapter = mine('lib/pg-db.mjs'), runner = mine('migrations/native-runner.mjs') + part('src/migrations.js', 'export const MIGRATION_RE', 'const unknownMsg'), connect = part('src/db-pg.js', 'async function loadPg', '// 升級檔'), keep = n => [n, 'retained'], none = [0, '—'];
const remaining = [
  ['Connection, DATABASE_URL, test database rules (src/db-pg.js)', connect, keep(connect), keep(connect), keep(connect), keep(connect)],
  ['Type parsers and syncIds (src/db-pg-core.js)', part('src/db-pg-core.js', 'export function typesFor', '// 轉好的 SQL 放快取') + part('src/db-pg-core.js', 'async syncIds()', 'close()'), 'same'],
  ['get, all, run, batch (lib/pg-db.mjs)', adapter, keep(adapter), keep(adapter), keep(adapter), keep(adapter)],
  ['Restore lock (restore-write-guard.js, guarded-writes.js)', lines('src/restore-write-guard.js') + lines('src/guarded-writes.js'), 'same'],
  ['Workspace fence (workspace-write-node.js); cannot be switched on with PostgreSQL today', lines('src/workspace-write-node.js'), 'same'],
  ['Migration runner (native-runner.mjs + planning)', runner, keep(runner), keep(runner), [runner, 'retained for sites below 051'], keep(runner)],
  ['Delivery triggers and functions (flow-delivery-pg.sql)', lines('src/flow-delivery-pg.sql'), 'same'],
  ['Old migrations as PostgreSQL SQL (51 files, frozen)', fs.readdirSync(path.join(HERE, 'native/migrations')).reduce((n, f) => n + mine('native/migrations/' + f), 0), 'same'],
  ['Tables, indexes, view (schema.sql)', mine('native/schema.sql') - lines('src/flow-delivery-pg.sql'), keep(mine('native/schema.sql') - lines('src/flow-delivery-pg.sql')), keep(mine('native/schema.sql') - lines('src/flow-delivery-pg.sql')), [0, 'removed'], [0, 'removed']],
  ['One-way import of a SQLite file (scripts/sqlite-to-pg.js); needs node:sqlite, not db-node.js', lines('scripts/sqlite-to-pg.js'), 'same'],
  ['Row type generator (scripts/db-tables.mjs, reading PostgreSQL instead of node:sqlite)', lines('scripts/db-tables.mjs'), keep(lines('scripts/db-tables.mjs')), [lines('scripts/db-tables.mjs'), 'retained until the last raw SQL module is moved'], [lines('scripts/db-tables.mjs'), 'retained until the last raw SQL module is moved'], [lines('scripts/db-tables.mjs'), 'retained until the last raw SQL module is moved']],
  ['SQL checker (check-pg.mjs)', 0, [mine('mistakes/check-pg.mjs'), 'introduced'], [0, 'raw SQL stays unchecked, or introduced as in A'], [0, 'raw SQL stays unchecked, or introduced as in A'], [0, 'raw SQL stays unchecked, or introduced as in A']],
  ['$1 numbering helper / Drizzle wiring (sql.ts / orm.ts)', 0, [mine('queries/a/sql.ts'), 'introduced'], [mine('queries/b/orm.ts') + 2, 'introduced, with array rows in the adapter'], [mine('queries/b/orm.ts') + 2, 'introduced, with array rows in the adapter'], [mine('queries/b/orm.ts') + 2, 'introduced, with array rows in the adapter']],
  ['Drizzle schema (TypeScript)', 0, none, [mine('drizzle/schema.ts'), 'introduced, a second copy of schema.sql'], [mine('drizzle/schema.ts'), 'introduced, replaces schema.sql'], [mine('drizzle/schema.ts'), 'introduced, replaces schema.sql']],
  ['Keeping the copy equal: pull + corrections, comparison', 0, none, [mine('drizzle/build-schema.mjs'), 'introduced'], none, none],
  ['Lock, baseline, downgrade check around the Drizzle migrator', 0, none, none, [mine('migrations/drizzle-safe.mjs'), 'introduced'], none],
  ['Copying generated SQL into migrations/, removing "public".', 0, none, none, none, [10, 'introduced (estimate; it is a few expressions in migrations/run.mjs)']],
  ['Snapshots for drizzle-kit (generated, bytes for 11 migrations)', 0, none, none, ['2,588 KB with 0.31, 553 KB with 1.0-rc.6', 'introduced'], ['the same', 'introduced']],
].map(([what, now, a, b, c, h]) => ({ what, now, ...(a === 'same' ? { A: keep(now), B: keep(now), C: keep(now), hybrid: keep(now) } : { A: a, B: b, C: c, hybrid: h }) }));
const DATA = /Old migrations|Tables, indexes|Drizzle schema|Delivery triggers|Snapshots/, sum = (key, data) => remaining.filter(r => DATA.test(r.what) === data).reduce((n, r) => n + (typeof r[key]?.[0] === 'number' ? r[key][0] : 0), 0);
const totals = Object.fromEntries(['A', 'B', 'C', 'hybrid'].map(k => [k, { programCode: sum(k, false), schemaAndMigrations: sum(k, true) }]));
// ---- the four ported modules
const count = file => { const text = fs.readFileSync(file, 'utf8'), source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true); let sqlTags = 0, casts = 0; (function v(n) { if (ts.isTaggedTemplateExpression(n) && n.tag.getText().startsWith('sql')) sqlTags++; if (ts.isAsExpression(n) && n.type.getText() !== 'const' && n.type.getText() !== 'unknown') casts++; ts.forEachChild(n, v); })(source); return { lines: code(text), characters: text.length, rawSqlFragments: sqlTags, typeCasts: casts }; };
const modules = Object.fromEntries(['audit-log', 'project-templates', 'recovery', 'login-attempts'].map(m => [m, { production: m === 'login-attempts' ? null : count(path.join(ROOT, `src/${m}.ts`)), A: count(path.join(HERE, `queries/a/${m}.ts`)), B: count(path.join(HERE, `queries/b/${m}.ts`)) }]));
const checker = { 'check-pg.mjs': [code(own('mistakes/check-pg.mjs')), mine('mistakes/check-pg.mjs'), own('mistakes/check-pg.mjs').length], 'prototype check-sql.mjs + read-sql.mjs': [code(src('experiments/db-architecture/sql-check/check-sql.mjs')) + code(src('experiments/db-architecture/sql-check/read-sql.mjs')), await prototype('check-sql.mjs') + await prototype('read-sql.mjs'), src('experiments/db-architecture/sql-check/check-sql.mjs').length + src('experiments/db-architecture/sql-check/read-sql.mjs').length] };
const out = { retirement, retirementTotal: Object.values(retirement).reduce((a, b) => a + b, 0), remaining, totals, modules, checkerLinesAsWrittenPrettierCharacters: checker, poolGuardLines: mine('guards/pool-guard.mjs') }; save('infrastructure.json', out);
console.log('removed by the retirement', out.retirementTotal, retirement); for (const r of remaining) console.log(r.what.padEnd(82), ...['A', 'B', 'C', 'hybrid'].map(k => `${k}: ${r[k][0]} ${r[k][1]}`.padEnd(34))); console.log(totals); console.log(JSON.stringify(modules, null, 1).replace(/\n\s{3,}/g, ' ')); console.log(checker);
