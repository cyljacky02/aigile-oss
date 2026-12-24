// Converts every statement whose text is known, checks the result with tsc and PostgreSQL, and compares the size with the same statement as SQL in TypeScript.
//   AIGILE_TEST_PG_URL=… node codemod/run.mjs   → results/codemod.json, .tmp/all.ts
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import { pathToFileURL } from 'node:url';
import prettier from 'prettier'; import { convert } from './to-drizzle.mjs';
import { openPgDb, connectPg } from '../../../src/db-pg.js';
const HERE = path.resolve(import.meta.dirname, '..'), TMP = path.join(HERE, '.tmp'), sites = JSON.parse(fs.readFileSync(path.join(TMP, 'sites.json')));
const schemaTs = fs.readFileSync(path.join(HERE, 'schema.ts'), 'utf8'), tables = {};
for (const [, name, body] of schemaTs.matchAll(/^export const (\w+) = pgTable\("\w+", \{\n([\s\S]*?)\n\}/gm)) tables[name] = [...body.matchAll(/^\t(\w+):/gm)].map(m => m[1]);
const fmt = code => prettier.format(code, { parser: 'typescript', printWidth: 80 });
const lines = s => s.split('\n').filter(l => l.trim()).length;
const tokens = s => (s.match(/[A-Za-z_$][\w$]*|\d+|[^\s\w]/g) ?? []).length;
const TS = { 16: 'number', 17: 'Uint8Array', 20: 'number', 23: 'number', 25: 'string', 1700: 'number', 114: 'string', 1009: 'string[]', 1016: 'number[]' };
const SAMPLE = { 20: 1, 23: 1, 25: "'x'", 16: true, 1700: 1, 1009: ['x'], 1016: [1] };

/** the row type a greenfield TypeScript module writes next to its SQL */
function rowType(cols) {
  if (!cols.length) return '';
  const by = Map.groupBy(cols, c => c.table ?? ''), out = [];
  for (const [t, list] of by) { if (!t || !tables[t]) { out.push(`{ ${list.map(c => `${/^\w+$/.test(c.name) ? c.name : JSON.stringify(c.name)}: ${TS[c.type] ?? 'unknown'}`).join('; ')} }`); continue; }
    const all = tables[t].filter(c => c !== 'rowid').every(c => list.some(l => l.name === c)); out.push(all ? `Row<"${t}">` : `Row<"${t}", ${list.map(l => `"${l.name}"`).join(' | ')}>`); }
  return `<${out.join(' & ')}>`;
}
/** SQL as the project's TypeScript modules lay it out: short ones on one line, longer ones as a template with a line per clause, at most 80 wide */
function layout(sql, quote = true) {
  const flat = sql.replace(/\s+/g, ' ').trim();
  if (flat.length <= 72) return quote ? JSON.stringify(flat) : flat;
  const out = []; for (const clause of flat.split(/ (?=(?:FROM|WHERE|LEFT JOIN|JOIN|ORDER BY|GROUP BY|VALUES|SET|ON CONFLICT|RETURNING|UNION|SELECT)\b)/)) { let line = ''; for (const w of clause.split(' ')) { if (line && (line + ' ' + w).length > 76) { out.push(line); line = '  ' + w; } else line = line ? line + ' ' + w : w; } out.push(line); }
  return quote ? '`' + out.join('\n      ') + '`' : out.join('\n      ');
}

const rows = [], typed = [], imports = new Set();
const single = sites.filter(s => s.texts?.length === 1 && !s.texts[0].error && s.args && !s.spread);
for (const [i, s] of single.entries()) {
  const { sql, types, columns } = s.texts[0], arg = n => s.args[n - 1];
  if (s.args.length !== types.length) { rows.push({ at: s.at, skip: 'arguments' }); continue; }
  const cols = columns.filter(c => c.name !== 'rowid');
  let real, check;
  try {
    real = convert(sql, { layoutSql: x => layout(x, false), tables, columns: cols, types, param: (n, inSql) => (inSql && [1009, 1016].includes(types[n - 1]) ? `sql.param(${arg(n)})` : arg(n)) });
    check = convert(sql, { tables, columns: cols, types, param: (n, inSql) => (inSql && [1009, 1016].includes(types[n - 1]) ? `sql.param(p${i}[${n - 1}])` : `p${i}[${n - 1}]`) });
  } catch (e) { rows.push({ at: s.at, error: String(e.message ?? e), sql }); continue; }
  const read = s.how === 'get' || s.how === 'all', sep = x => (read || s.how === 'run' ? `await ${x}` : x), first = s.how === 'get' ? 'const [row] = ' : read ? 'const rows = ' : '';
  const native = s.how === 'batch' ? `const s: Statement = [${layout(sql.replace(/\$\d+/g, '?'))}, [${s.args.join(', ')}]];` : `${read ? (s.how === 'get' ? 'const row = ' : 'const rows = ') : ''}await db.${s.how}${read ? rowType(cols) : ''}(${[layout(sql.replace(/\$\d+/g, '?')), ...s.args].join(', ')});`;
  const drizzle = [...real.setup, `${s.how === 'batch' ? 'const s = ' : first}${sep(real.code)};`].join('\n');
  let a, b; try { a = await fmt(native); b = await fmt(drizzle); } catch (e) { rows.push({ at: s.at, error: 'format: ' + e.message.slice(0, 200), drizzle }); continue; }
  rows.push({ at: s.at, how: s.how, kind: real.kind, reason: real.reason, fragments: real.fragments, assertions: real.assertions, sql, columns: cols.map(c => c.name), native: { lines: lines(a), chars: a.replace(/\s+/g, ' ').length, tokens: tokens(a) }, drizzle: { lines: lines(b), chars: b.replace(/\s+/g, ' ').length, tokens: tokens(b), code: b }, i });
  check.imports.forEach(x => imports.add(x));
  typed.push(`export const q${i} = (p${i}: [${types.map(t => TS[t] ?? 'any').join(', ')}]) => { ${check.setup.join(' ')} return ${check.code}; };`);
}
const ops = [...imports].filter(x => !x.startsWith('t:') && x !== 'alias'), used = [...imports].filter(x => x.startsWith('t:')).map(x => x.slice(2));
fs.writeFileSync(path.join(TMP, 'all.ts'), `// @ts-nocheck-off\nimport { ${ops.join(', ')} } from "drizzle-orm";\nimport { alias } from "drizzle-orm/pg-core";\nimport { drizzle } from "drizzle-orm/node-postgres";\nimport { ${used.join(', ')} } from "../schema.ts";\nconst db = drizzle.mock();\n${typed.join('\n')}\n`);

// 1. TypeScript
fs.writeFileSync(path.join(TMP, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true, types: ['node'] }, files: ['all.ts'] }));
const t0 = Date.now(); let tsc = ''; try { execFileSync('npx', ['tsc', '-p', TMP], { cwd: HERE, encoding: 'utf8' }); } catch (e) { tsc = e.stdout; } const tscMs = Date.now() - t0;
const offset = fs.readFileSync(path.join(TMP, 'all.ts'), 'utf8').split('\n'), bad = new Map(); for (const [, line, msg] of tsc.matchAll(/all\.ts\((\d+),\d+\): error (.*)/g)) { const id = /^export const q(\d+)/.exec(offset[line - 1])?.[1]; if (id && !bad.has(+id)) bad.set(+id, msg.slice(0, 260)); }

// 2. PostgreSQL: the same plan as the original statement (empty tables, generic plan)
const url = process.env.AIGILE_TEST_PG_URL, schema = `evalpg_codemod_${process.pid}`; await (await openPgDb(url, { schema, legacyProjects: false })).close();
const client = await connectPg(url); await client.query(`SET search_path = ${schema}`);
const mod = await import(pathToFileURL(path.join(TMP, 'all.ts')));
const plan = async (sql, params) => { const r = await client.query({ text: 'EXPLAIN (COSTS OFF, VERBOSE) ' + sql, values: params }); return r.rows.map(x => x['QUERY PLAN']).join('\n'); };
// the same statement can differ in alias names, in = ANY(list) or IN (…), in the type of a constant and in the order of AND conditions
const norm = p => {
  for (const [, t, a] of p.matchAll(/ on evalpg_\w+\.(\w+) (\w+)$/gm)) p = p.replace(new RegExp(`(?<![\\w.])${a}\\.`, 'g'), t + '.');
  return p.split('\n').filter(l => !/^\s*(Output|Inner Unique|Presorted Key):/.test(l)).map(l => l.replace(/ on evalpg_\w+\.(\w+)( \w+)?$/, ' on $1').replace(/::(text|bigint|integer|numeric)\b/g, '').replace(/ COLLATE "C"/g, '').replace(/'(\d+)'/g, '$1').replace(/_\d+\b/g, '')).map(l => (/(Filter|Cond|Key): /.test(l) ? l.replace(/: .*/, m => ': ' + m.slice(2).replace(/[()]/g, '').split(/ AND /).map(x => { const e = / (=|<>) /.exec(x); return e && x.split(e[0]).length === 2 ? x.split(e[0]).sort().join(e[0]) : x; }).sort().join(' AND ')) : l)).join('\n');
};
const PG = { 20: 7, 23: 7, 25: 'x', 16: true, 1700: 7, 114: '{}', 1009: ['x'], 1016: [7], 17: Buffer.from('x') };
for (const r of rows) {
  if (r.i === undefined) continue; if (bad.has(r.i)) r.tsc = bad.get(r.i);
  const { types } = single[r.i].texts[0], values = types.map(t => PG[t] ?? null);
  try { const q = mod[`q${r.i}`](values), { sql, params } = q.toSQL ? q.toSQL() : q.getQuery?.() ?? q.getSQL(); r.sqlText = sql; if (r.kind === 'raw') { r.pg = 'raw'; continue; }
    const mine = await plan(sql, params), theirs = await plan(r.sql.replace(/= ANY\((\$\d+)\)/g, 'IN ($1)').replace(/<> ALL\((\$\d+)\)/g, 'NOT IN ($1)'), values.map((v, i) => (Array.isArray(v) && new RegExp(`(ANY|ALL)\\(\\$${i + 1}\\)`).test(r.sql) ? v[0] : v))); r.pg = norm(mine) === norm(theirs) ? 'same plan' : 'other plan'; if (r.pg === 'other plan') r.plans = [theirs, mine];
  } catch (e) { r.pg = 'error'; r.pgError = e.message; }
}
await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end();
const done = rows.filter(r => r.i !== undefined), sum = (k, m, l = done) => l.reduce((n, r) => n + r[k][m], 0), count = (l, k) => Object.fromEntries([...Map.groupBy(l, r => String(r[k])).entries()].map(([a, b]) => [a, b.length]).sort((a, b) => b[1] - a[1]));
const size = l => ({ statements: l.length, nativeLines: sum('native', 'lines', l), drizzleLines: sum('drizzle', 'lines', l), nativeChars: sum('native', 'chars', l), drizzleChars: sum('drizzle', 'chars', l), nativeTokens: sum('native', 'tokens', l), drizzleTokens: sum('drizzle', 'tokens', l) });
const summary = { sitesInSrc: sites.length, attempted: single.length, converted: done.length, notConverted: rows.filter(r => r.i === undefined).map(r => r.at + ' ' + (r.error ?? r.skip)), kind: count(done, 'kind'), rawReasons: count(done.filter(r => r.kind === 'raw'), 'reason'), pg: count(done, 'pg'), tscMs, tscErrors: done.filter(r => r.tsc).length, assertions: done.reduce((n, r) => n + r.assertions, 0), withFragments: done.filter(r => r.fragments).length, all: size(done), builder: size(done.filter(r => r.kind === 'builder')), fragments: size(done.filter(r => r.kind === 'fragments')), raw: size(done.filter(r => r.kind === 'raw')), byHow: Object.fromEntries([...Map.groupBy(done, r => r.how)].map(([k, l]) => [k, size(l)])) };
fs.mkdirSync(path.join(HERE, 'results'), { recursive: true }); fs.writeFileSync(path.join(TMP, 'codemod-rows.json'), JSON.stringify(rows, null, 1)); fs.writeFileSync(path.join(HERE, 'results/codemod.json'), JSON.stringify(summary, null, 1)); console.log(JSON.stringify(summary, null, 1));
