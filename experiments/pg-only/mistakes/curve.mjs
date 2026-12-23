// The cost and benefit of a smaller checker. A0: generated types only. A1 to A3: variants/a1.mjs to a3.mjs. A4: check-pg.mjs.
//   node mistakes/curve.mjs     needs the native SQL branch: git -C ../.. archive 90f7351 src migrations package.json scripts | tar -x -C .tmp/native
// Two sets of mistakes: "ported" (the four modules of queries/a, as in mistakes.json) and "production" (join, human-intros, force-stop and recovery of that
// branch, with the generator and the contract-test results of ../db-architecture, so that every mistake also says whether a contract test fails).
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url'; import ts from 'typescript'; import prettier from '../../../node_modules/prettier/index.mjs';
import { HERE, ROOT, PG_URLS, nativeDb, save, code } from '../lib/lab.mjs'; import { placesFor } from './places.mjs'; import { openPg, checkSources, OPTIONS } from './check-pg.mjs';
import { check as a1 } from './variants/a1.mjs'; import { check as a2 } from './variants/a2.mjs'; import { check as a3 } from './variants/a3.mjs';
const NATIVE_SRC = path.join(HERE, '.tmp/native/src'), { numbered } = await import(path.join(NATIVE_SRC, 'db-pg.js')), KEYS = ['A0', 'A1', 'A2', 'A3', 'A4'], EVERY = Number(process.env.EVERY) || 1;
const db = await nativeDb('pg16', { max: 4 }), pg = await openPg(db.pool), client = await db.pool.connect();

if (process.argv[2] === '--a4') { // a child process, to time A4 like the others
  const files = fs.readdirSync(NATIVE_SRC).filter(f => /\.(js|ts)$/.test(f) && !f.endsWith('.d.ts')).map(f => path.join(NATIVE_SRC, f)), r = await checkSources(ts.createProgram(files, OPTIONS), files, pg, { translate: text => ({ text: numbered(text), arrays: [] }) });
  for (const p of r.problems) console.log(`${p.file}:${p.line} ${p.message}`); console.log(`${r.statements} SQL texts, ${new Set(r.unknown.map(u => u.file + u.line)).size} not checked, ${r.problems.length} problems`); client.release(); pg.close(); await db.close(); process.exit(0);
}
// ---- the $(value) helper exists only in the ported modules; production writes ?. Its rules are therefore here and not in the variants
const alias = (n, checker) => checker.getTypeAtLocation(n).aliasSymbol?.name, inline = (n, checker) => { const d = ts.isIdentifier(n) && checker.getSymbolAtLocation(n)?.valueDeclaration; return d && ts.isVariableDeclaration(d) && d.initializer && ts.isArrowFunction(d.initializer) ? d.initializer.body : null; };
const extra = {
  texts(node, go, checker) { if (!ts.isCallExpression(node)) return null; if (alias(node.expression, checker) === 'Bind') return ['?']; if (node.arguments.length !== 1 || alias(node.arguments[0], checker) !== 'Bind') return null; const body = inline(node.expression, checker); return body ? go(body) : ['TRUE']; },
  values(node, checker) { const out = []; (function walk(n) { if (ts.isCallExpression(n)) { if (alias(n.expression, checker) === 'Bind') return void out.push(n.arguments[0]); const body = n.arguments.length === 1 && alias(n.arguments[0], checker) === 'Bind' && inline(n.expression, checker); if (body) return walk(body); } if (ts.isTemplateExpression(n)) n.templateSpans.forEach(s => walk(s.expression)); })(node); return out.length ? out : null; },
};
// ---- the generator of ../db-architecture/types/mutations.mjs, taken from its text because that file runs everything when imported
const old = fs.readFileSync(path.join(ROOT, 'experiments/db-architecture/types/mutations.mjs'), 'utf8'), sqlite = new DatabaseSync(':memory:'); sqlite.exec(fs.readFileSync(path.join(ROOT, 'src/schema.sql'), 'utf8'));
const cut = (a, b) => { const i = old.indexOf(a), j = old.indexOf(b, i); if (i < 0 || j < 0) throw new Error('mutations.mjs changed: ' + a); return old.slice(i, j); };
const oldPlaces = new Function('ts', 'db', `${cut('const tables = new Set()', 'const tmp = ')}\nreturn mistakes;`)(ts, sqlite), newPlaces = await placesFor(db);
const KIND = { 'argument missing (D only)': 'value missing', 'value missing (cannot happen in B)': 'value missing' }, tested = new Map();
for (const m of JSON.parse(fs.readFileSync(path.join(ROOT, 'experiments/db-architecture/results/mutations.json'), 'utf8')).mistakes.filter(m => m.alt === 'D')) { const key = [m.module, m.line, m.kind, m.change].join('|'); tested.set(key, [...(tested.get(key) ?? []), m.tests]); }

const results = [], sets = { ported: [path.join(HERE, 'queries/a'), ['audit-log', 'login-attempts', 'project-templates', 'recovery']], production: [NATIVE_SRC, ['join', 'human-intros', 'force-stop', 'recovery']] };
for (const [set, [dir, modules]] of Object.entries(sets)) for (const name of modules) {
  const file = path.join(dir, name + '.ts'), original = fs.readFileSync(file, 'utf8'); let text = original, version = 0;
  const service = ts.createLanguageService({ getScriptFileNames: () => [file], getScriptVersion: f => (path.resolve(f) === file ? String(version) : '0'), getScriptSnapshot: f => (path.resolve(f) === file ? ts.ScriptSnapshot.fromString(text) : fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined), getCurrentDirectory: () => dir, getCompilationSettings: () => OPTIONS, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories });
  const run = async () => { const program = service.getProgram(), use = set === 'ported' ? extra : undefined, out = { A0: service.getSyntacticDiagnostics(file).length + service.getSemanticDiagnostics(file).length }; for (const [key, check] of [['A1', a1], ['A2', a2], ['A3', a3]]) out[key] = (await check(program, [file], { numbered, client, extra: use })).problems.length; out.A4 = (await checkSources(program, [file], pg, { translate: t => ({ text: numbered(t), arrays: [] }) })).problems.length; return out; };
  const clean = await run(); if (Object.values(clean).some(Boolean)) throw new Error(`${set} ${name} unchanged: ${JSON.stringify(clean)}`);
  const source = service.getProgram().getSourceFile(file), checker = service.getProgram().getTypeChecker(), list = (set === 'ported' ? newPlaces(source, checker, 'A') : oldPlaces(source, 'D', checker)).filter((_, i) => i % EVERY === 0);
  for (const m of list) {
    text = original.slice(0, m.start) + m.text + original.slice(m.end); version++; const found = await run(), short = s => s.replace(/\s+/g, ' ').slice(0, 60), line = original.slice(0, m.start).split('\n').length, change = `${short(original.slice(m.start, m.end))} -> ${short(m.text)}`;
    results.push({ set, module: name, kind: KIND[m.kind] ?? m.kind, line, change, caught: KEYS.filter((k, i) => found.A0 || (i && found[k])), test: set === 'production' ? tested.get([name, line, m.kind, change].join('|'))?.shift() ?? null : undefined });
  }
  console.log(set, name, list.length); service.dispose();
}
client.release(); pg.close(); await db.close();

const other = k => /swapped|value missing/.test(k), rate = (list, hit) => `${list.filter(hit).length} of ${list.length}`, tables = {};
const groups = { ported: r => r.set === 'ported', 'unseen (join, human-intros, force-stop)': r => r.set === 'production' && r.module !== 'recovery', 'production, all four': r => r.set === 'production' };
for (const [group, inGroup] of Object.entries(groups)) { const all = results.filter(inGroup), kinds = [...new Set(all.map(r => r.kind))].sort((a, b) => other(a) - other(b)), row = list => Object.fromEntries(KEYS.map(k => [k, rate(list, r => r.caught.includes(k))]));
  tables[group] = { ...Object.fromEntries(kinds.map(k => [k, row(all.filter(r => r.kind === k))])), 'SIX MAIN KINDS': row(all.filter(r => !other(r.kind))), 'ALL EIGHT': row(all) }; console.log(group); console.table(tables[group]); }
const known = results.filter(r => typeof r.test === 'boolean'), neither = {}; for (const kind of [...new Set(known.map(r => r.kind)), 'ALL']) { const list = known.filter(r => kind === 'ALL' || r.kind === kind); neither[kind] = { mistakes: list.length, 'contract tests': list.filter(r => r.test).length, ...Object.fromEntries(KEYS.map(k => [`missed by ${k} and tests`, list.filter(r => !r.test && !r.caught.includes(k)).length])) }; }
console.log('production mistakes with a contract-test result:', known.length, 'without:', results.filter(r => r.set === 'production').length - known.length); console.table(neither);

const cost = {}, count = async f => code(await prettier.format(fs.readFileSync(path.join(HERE, 'mistakes', f), 'utf8'), { parser: 'babel' }));
for (const [key, args, file] of [['A1', ['mistakes/variants/a1.mjs', '.tmp/native'], 'variants/a1.mjs'], ['A2', ['mistakes/variants/a2.mjs', '.tmp/native'], 'variants/a2.mjs'], ['A3', ['mistakes/variants/a3.mjs', '.tmp/native'], 'variants/a3.mjs'], ['A4', ['mistakes/curve.mjs', '--a4'], 'check-pg.mjs']]) {
  const seconds = []; let out; for (let i = 0; i < 3; i++) { const t = performance.now(); out = spawnSync(process.execPath, args, { cwd: HERE, encoding: 'utf8', env: { ...process.env, AIGILE_TEST_PG_URL: PG_URLS.pg16 } }).stdout.trim().split('\n'); seconds.push((performance.now() - t) / 1000); }
  cost[key] = { lines: await count(file), texts: out.at(-1), alarms: out.slice(0, -1).map(l => l.replaceAll(path.join(HERE, '.tmp/native') + '/', '')), seconds: +seconds.sort((a, b) => a - b)[1].toFixed(1) }; }
console.log(cost); save('curve.json', { nativeCommit: '90f7351', cost, tables, neither, missedByBoth: Object.fromEntries(KEYS.map(k => [k, known.filter(r => !r.test && !r.caught.includes(k)).map(r => `${r.module}:${r.line} ${r.kind}: ${r.change}`)])), mistakes: results });
