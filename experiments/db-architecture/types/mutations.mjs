// Puts one SQL mistake at a time into the four group 2 modules, in the merged version (D) and in the Kysely version (B),
// and records which check notices: the TypeScript compiler, the SQL checker (D only), and the module's own contract test.
//   node types/mutations.mjs            about 3 minutes; EVERY=3 takes every third mistake
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process'; import { DatabaseSync } from 'node:sqlite'; import { pathToFileURL } from 'node:url'; import ts from 'typescript';
import { HERE } from '../lib/lab.mjs'; import { checkSources } from '../sql-check/check-sql.mjs';
const ROOT = path.resolve(HERE, '../..'), SCHEMA = fs.readFileSync(path.join(ROOT, 'src/schema.sql'), 'utf8'), EVERY = Number(process.env.EVERY) || 1;
const TESTS = { join: 'join', 'human-intros': 'member-intro', 'force-stop': 'force-stop', recovery: 'message-recovery' };
const db = new DatabaseSync(':memory:'); db.exec(SCHEMA); const tables = new Set(), columns = new Set();
for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) { tables.add(name); for (const c of db.prepare('SELECT name FROM pragma_table_info(?)').all(name)) columns.add(c.name); }
const typo = w => w.slice(0, -1) + (w.endsWith('x') ? 'y' : 'x');
const SQL = /^\s*(SELECT|INSERT|UPDATE|DELETE)\b|\b(IS NULL|AS override|EXISTS|DO UPDATE SET)\b| = \?/;

/** Every mistake as { kind, start, end, text } edits on the module */
function mistakes(source, alt, checker) {
  const required = new Map([...tables].map(t => [t, new Map(db.prepare('SELECT name, "notnull" AS n, dflt_value AS d, pk FROM pragma_table_info(?)').all(t).map(c => [c.name, { notNull: !!c.n || !!c.pk, required: !!c.n && c.d === null && !c.pk }]))]));
  /** A value of the other type, for an expression TypeScript knows to be text or a number */
  const otherType = node => { const type = checker.getTypeAtLocation(node), kinds = (type.isUnion() ? type.types : [type]).filter(t => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))); return kinds.length && kinds.every(t => t.flags & ts.TypeFlags.StringLike) ? '42' : kinds.length && kinds.every(t => t.flags & ts.TypeFlags.NumberLike) ? '"x"' : null; };
  const out = [], add = (kind, start, end, text) => out.push({ kind, start, end, text });
  const visit = node => {
    if (alt === 'D') {
      const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node);
      const whole = ts.isStringLiteralLike(node) ? node : node.parent?.kind === ts.SyntaxKind.TemplateSpan ? node.parent.parent : node.parent;
      if (literal && SQL.test(whole.getText().slice(1))) {
        const at = node.getStart(), raw = node.getText(), code = raw.replace(/'(?:[^'])*'/g, m => ' '.repeat(m.length));
        for (const m of code.matchAll(/\b[a-z_]{2,}\b/g)) if (tables.has(m[0]) && /(FROM|INTO|UPDATE|JOIN)\s+$/.test(code.slice(0, m.index))) add('misspelled table', at + m.index, at + m.index + m[0].length, typo(m[0])); else if (columns.has(m[0]) && !/\bAS\s+$/i.test(code.slice(0, m.index))) add('misspelled column', at + m.index, at + m.index + m[0].length, typo(m[0]));
        const list = /^["`]\s*SELECT ((?:[a-z_.]+, )+[a-z_.]+)\s+FROM/.exec(raw); // forget one selected column
        if (list) { let from = raw.indexOf(list[1]); for (const item of list[1].split(', ')) { const last = from + item.length === raw.indexOf(list[1]) + list[1].length; add('column missing from SELECT', at + from - (last ? 2 : 0), at + from + item.length + (last ? 0 : 2), ''); from += item.length + 2; } }
      }
      const args = ts.isCallExpression(node) && /^db\.(get|all|run)$/.test(node.expression.getText().replace(/\s/g, '')) ? node.arguments.slice(1) : ts.isArrayLiteralExpression(node) && ts.isArrayLiteralExpression(node.parent) && node.parent.elements.length === 2 && node.parent.elements[1] === node && (ts.isStringLiteralLike(node.parent.elements[0]) || ts.isTemplateExpression(node.parent.elements[0])) ? [...node.elements] : [];
      args.forEach((arg, i) => { if (ts.isSpreadElement(arg)) return; const other = otherType(arg); if (other) add('value of the wrong type', arg.getStart(), arg.getEnd(), other); const next = args[i + 1]; if (next) add('argument missing (D only)', arg.getStart(), next.getStart(), ''); if (next && !ts.isSpreadElement(next) && next.getText() !== arg.getText()) add('two values swapped', arg.getStart(), next.getEnd(), `${next.getText()}, ${arg.getText()}`); });
      const sqlNode = args.length && (ts.isCallExpression(node) ? node.arguments[0] : node.parent.elements[0]), insert = sqlNode && /^["`](\s*INSERT INTO (\w+) \()([^)]*)(\) VALUES \()([^)]*)\)/.exec(sqlNode.getText());
      if (insert && !args.some(ts.isSpreadElement) && insert[5].split(',').every(x => x.trim() === '?') && insert[5].split(',').length === args.length) insert[3].split(/,\s*/).forEach((name, k, names) => {
        const column = required.get(insert[2])?.get(name.trim()), from = sqlNode.getStart() + 1, keep = (list, glue) => list.filter((_, i) => i !== k).join(glue); if (column?.notNull) add('NULL into a NOT NULL column', args[k].getStart(), args[k].getEnd(), 'null');
        if (column?.required && names.length > 1) add('required column left out of an INSERT', from + insert[1].length, args.at(-1).getEnd(), `${keep(names, ', ')}${insert[4]}${keep(insert[5].split(','), ',')})${sqlNode.getText().slice(insert[0].length)}${source.text.slice(sqlNode.getEnd(), args[0].getStart())}${keep(args.map(a => a.getText()), ', ')}`); });
    } else {
      const call = node.parent && ts.isCallExpression(node.parent) ? node.parent : node.parent && ts.isArrayLiteralExpression(node.parent) && ts.isCallExpression(node.parent.parent) ? node.parent.parent : null;
      const method = call && (ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : call.expression.getText());
      if (ts.isStringLiteral(node) && method) {
        const base = node.text.split(' as ')[0], word = base.split('.').at(-1), at = node.getStart() + 1 + base.length - word.length;
        if (/^(selectFrom|insertInto|updateTable|leftJoin|innerJoin)$/.test(method) && tables.has(base) && call.arguments[0] === node) add('misspelled table', node.getStart() + 1, node.getStart() + 1 + base.length, typo(base));
        else if (columns.has(word) && !/^(as|event|includes|notice|get|randId|requireAdmin|expireRecoveryFiles|acknowledge|val|when|then)$/.test(method) && !(/^(where|eb|on)$/.test(method) && call.arguments[2] === node)) add('misspelled column', at, at + word.length, typo(word));
        if (method === 'select' && ts.isArrayLiteralExpression(node.parent) && node.parent.elements.every(ts.isStringLiteral)) { const list = node.parent.elements, i = list.indexOf(node), next = list[i + 1]; add('column missing from SELECT', next ? node.getStart() : list[i - 1].getEnd(), next ? next.getStart() : node.getEnd(), ''); }
      }
      if (ts.isCallExpression(node) && node.arguments.length === 3 && ts.isStringLiteral(node.arguments[0]) && columns.has(node.arguments[0].text.split('.').at(-1)) && /^(where|eb)$/.test(ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText())) { const value = node.arguments[2], other = otherType(value); if (other) add('value of the wrong type', value.getStart(), value.getEnd(), other); }
      if (ts.isObjectLiteralExpression(node) && inQuery(node)) node.properties.forEach((p, i, all) => {
        const name = p.name?.getText(); if (!columns.has(name)) return;
        if (ts.isShorthandPropertyAssignment(p)) add('misspelled column', p.getStart(), p.getEnd(), `${typo(name)}: ${name}`); else add('misspelled column', p.name.getStart(), p.name.getEnd(), typo(name));
        const table = tableOf(node), column = required.get(table)?.get(name), next = all[i + 1], own = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer, other = otherType(own); if (other) add('value of the wrong type', p.getStart(), p.getEnd(), `${name}: ${other}`);
        if (inQuery(node) === 'values' && column?.notNull) add('NULL into a NOT NULL column', p.getStart(), p.getEnd(), `${name}: null`); if (inQuery(node) === 'values' && column?.required) add('required column left out of an INSERT', p.getStart(), next ? next.getStart() : p.getEnd(), '');
        const value = x => (ts.isShorthandPropertyAssignment(x) ? x.name.getText() : x.initializer.getText()); if (next && value(next) !== value(p)) add('two values swapped', p.getStart(), next.getEnd(), `${name}: ${value(next)}, ${next.name.getText()}: ${value(p)}`);
      });
    }
    ts.forEachChild(node, visit);
  };
  const inQuery = node => { for (let n = node.parent, i = 0; n && i < 5; n = n.parent, i++) if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(values|set|doUpdateSet)$/.test(n.expression.name.text)) return n.expression.name.text; return false; };
  const tableOf = node => { for (let n = node.parent; n; n = n.parent) if (ts.isCallExpression(n)) { const m = /^q\.(?:insertInto|updateTable)\("(\w+)"/.exec(n.getText()); if (m) return m[1]; } return null; };
  visit(source); return out;
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mutants-')), results = [];
for (const alt of ['D', 'B']) {
  const dir = alt === 'D' ? path.join(ROOT, 'src') : path.join(HERE, 'group2'), options = { target: 9, module: 99, moduleResolution: 100, allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'] };
  for (const [name, test] of Object.entries(TESTS)) {
    const file = path.join(dir, `${name}.ts`), original = fs.readFileSync(file, 'utf8'); let text = original, version = 0;
    const service = ts.createLanguageService({ getScriptFileNames: () => [file], getScriptVersion: f => (path.resolve(f) === file ? String(version) : '0'), getScriptSnapshot: f => (path.resolve(f) === file ? ts.ScriptSnapshot.fromString(text) : fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined), getCurrentDirectory: () => dir, getCompilationSettings: () => options, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories });
    const compile = () => [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)].length, sqlProblems = () => new Set(checkSources(service.getProgram(), [file], SCHEMA).problems.map(p => p.message));
    if (compile()) throw new Error(`${alt} ${name} does not compile unchanged`); const known = alt === 'D' ? sqlProblems() : null;
    const list = mistakes(service.getProgram().getSourceFile(file), alt, service.getProgram().getTypeChecker()).filter((_, i) => i % EVERY === 0);
    for (const [i, m] of list.entries()) {
      text = original.slice(0, m.start) + m.text + original.slice(m.end); version++;
      const mutant = path.join(tmp, `${alt}-${name}-${i}.ts`); fs.writeFileSync(mutant, text);
      results.push({ alt, module: name, kind: m.kind, change: `${original.slice(m.start, m.end).replace(/\s+/g, ' ').slice(0, 60)} -> ${m.text.replace(/\s+/g, ' ').slice(0, 60)}`, line: original.slice(0, m.start).split('\n').length, compiler: compile() > 0, checker: alt === 'D' ? [...sqlProblems()].some(p => !known.has(p)) : null, mutant, url: pathToFileURL(file).href, test });
    }
    text = original; service.dispose();
  }
}
const runTest = r => new Promise(done => { const child = spawn(process.execPath, ['--import', path.join(HERE, 'types/mutant-hook.mjs'), ...(r.alt === 'B' ? ['--import', path.join(HERE, 'group2/register.mjs')] : []), `scripts/${r.test}-contract-test.js`], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, MUTANT_URL: r.url, MUTANT_FILE: r.mutant } }); const stop = setTimeout(() => child.kill('SIGKILL'), 20000); child.on('close', code => { clearTimeout(stop); r.tests = code !== 0; done(); }); });
for (const alt of ['D', 'B']) for (const [name, test] of Object.entries(TESTS)) { // a test that already fails would count every mistake as caught
  const file = path.join(alt === 'D' ? path.join(ROOT, 'src') : path.join(HERE, 'group2'), `${name}.ts`), unchanged = { alt, test, mutant: file, url: pathToFileURL(file).href }; await runTest(unchanged); if (unchanged.tests) throw new Error(`${alt} ${name}: the contract test fails without any mistake`);
}
const queue = [...results]; await Promise.all(Array.from({ length: 6 }, async () => { for (let r; (r = queue.shift());) await runTest(r); }));
fs.rmSync(tmp, { recursive: true, force: true });
const table = {}; for (const r of results) { const t = ((table[r.kind] ??= {})[r.alt] ??= { mistakes: 0, compiler: 0, checker: 0, compilerOrChecker: 0, contractTest: 0, nobody: 0 }); t.mistakes++; t.compiler += r.compiler; t.checker += !!r.checker; t.compilerOrChecker += r.compiler || !!r.checker; t.contractTest += r.tests;  t.nobody += !r.compiler && !r.checker && !r.tests; }
console.table(Object.entries(table).flatMap(([kind, by]) => Object.entries(by).map(([alt, t]) => ({ kind, alt, ...t }))));
fs.writeFileSync(path.join(HERE, 'results/mutations.json'), JSON.stringify({ table, mistakes: results.map(({ mutant, url, test, ...r }) => r) }, null, 1));
