// Experiment 5: one SQL mistake at a time in the four ported modules. Who notices before anything runs?
//   A        the TypeScript compiler, with types generated from the database
//   A+check  the same plus mistakes/check-pg.mjs
//   B        the TypeScript compiler with Drizzle 0.45.4;  B rc: with 1.0.0-rc.6
// The mistakes are of the same kinds as in ../db-architecture/types/mutations.mjs; the places come from each version's own code, so the numbers of places differ.
import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript';
import { HERE, nativeDb, save } from '../lib/lab.mjs'; import { checkSources, openPg, OPTIONS } from './check-pg.mjs'; import { queryToPg } from '../../../src/sql-pg.js';
const MODULES = ['audit-log', 'login-attempts', 'project-templates', 'recovery'], EVERY = Number(process.env.EVERY) || 1;
const db = await nativeDb('pg16', { max: 1 }), required = new Map(); // table → column → { notNull, required }
for (const c of await db.all('SELECT table_name t, column_name c, is_nullable n, column_default d, is_identity i FROM information_schema.columns WHERE table_schema = current_schema()')) { if (c.c === 'rowid') continue; if (!required.has(c.t)) required.set(c.t, new Map()); required.get(c.t).set(c.c, { notNull: c.n === 'NO', required: c.n === 'NO' && c.d === null && c.i !== 'YES' }); }
const tables = new Set(required.keys()), columns = new Set([...required.values()].flatMap(m => [...m.keys()])), typo = w => w.slice(0, -1) + (w.endsWith('x') ? 'y' : 'x');
const KEYWORDS = /\b(SELECT|INSERT|UPDATE|DELETE|IS NULL|EXISTS|SET|CASE)\b| = \$|\bselect\b|\binsert\b|\bcase\b/;

function mistakes(source, checker, option) {
  const out = [], add = (kind, start, end, text) => { if (source.text.slice(start, end) !== text) out.push({ kind, start, end, text }); }, typeOf = n => checker.getTypeAtLocation(n);
  const otherType = node => { const t = typeOf(node), kinds = (t.isUnion() ? t.types : [t]).filter(x => !(x.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))), all = f => kinds.length && kinds.every(x => x.flags & f); return all(ts.TypeFlags.StringLike) ? '42' : all(ts.TypeFlags.NumberLike) ? '"x"' : null; };
  /** names inside SQL text; also in B's sql`…` fragments */
  const words = node => { const at = node.getStart(), raw = node.getText(), code = raw.replace(/'(?:[^'])*'/g, m => ' '.repeat(m.length)); for (const m of code.matchAll(/\b[a-z_]{2,}\b/g)) { const before = code.slice(0, m.index); if (tables.has(m[0]) && /(FROM|INTO|UPDATE|JOIN)\s+$/i.test(before)) add('misspelled table', at + m.index, at + m.index + m[0].length, typo(m[0])); else if (columns.has(m[0]) && !/\bAS\s+$/i.test(before)) add('misspelled column', at + m.index, at + m.index + m[0].length, typo(m[0])); } };
  const swap = (a, b) => { if (a.getText() !== b.getText()) { const s = source.text; add('two values swapped', a.getStart(), b.getEnd(), b.getText() + s.slice(a.getEnd(), b.getStart()) + a.getText()); } };
  const literal = n => ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
  const wholeOf = n => (ts.isStringLiteralLike(n) ? n : n.parent?.kind === ts.SyntaxKind.TemplateSpan ? n.parent.parent : n.parent);
  const drizzleTable = n => ts.isIdentifier(n) && tables.has(n.text) && !!typeOf(n).getProperty('$inferSelect');
  const visitA = node => {
    if (literal(node) && KEYWORDS.test(wholeOf(node).getText())) { words(node);
      const list = /^["`]\s*SELECT ((?:[a-z_.]+, )+[a-z_.]+)\s+FROM/.exec(node.getText()); if (list) { const start = node.getStart() + node.getText().indexOf(list[1]); let from = start; const items = list[1].split(', '); items.forEach((item, i) => { const last = i === items.length - 1; add('column missing from SELECT', from - (last ? 2 : 0), from + item.length + (last ? 0 : 2), ''); from += item.length + 2; }); }
      const returning = /RETURNING ([a-z_]+), ([a-z_]+)[`"]$/.exec(node.getText()); if (returning) add('column missing from SELECT', node.getEnd() - 1 - returning[2].length - 2, node.getEnd() - 1, ''); }
    if (ts.isCallExpression(node) && typeOf(node.expression).aliasSymbol?.name === 'Bind') { const arg = node.arguments[0], other = otherType(arg); if (other) add('value of the wrong type', arg.getStart(), arg.getEnd(), other); }
    if (ts.isTemplateExpression(node)) { const binds = node.templateSpans.map(s => s.expression).filter(e => ts.isCallExpression(e) && typeOf(e.expression).aliasSymbol?.name === 'Bind').map(e => e.arguments[0]); binds.forEach((b, i) => { if (binds[i + 1]) swap(b, binds[i + 1]); }); }
    const call = ts.isCallExpression(node) && /^db\.(get|all|run)$/.test(node.expression.getText().replace(/\s/g, '')), pair = ts.isArrayLiteralExpression(node) && ts.isArrayLiteralExpression(node.parent) && node.parent.elements.length === 2 && node.parent.elements[1] === node && (ts.isStringLiteralLike(node.parent.elements[0]) || ts.isTemplateExpression(node.parent.elements[0]));
    const args = call ? [...node.arguments.slice(1)] : pair ? [...node.elements] : [], sqlNode = call ? node.arguments[0] : pair ? node.parent.elements[0] : null;
    args.forEach((arg, i) => { if (ts.isSpreadElement(arg)) return; const other = otherType(arg), next = args[i + 1]; if (other) add('value of the wrong type', arg.getStart(), arg.getEnd(), other); if (next) add('value missing (cannot happen in B)', arg.getStart(), next.getStart(), ''); if (next && !ts.isSpreadElement(next)) swap(arg, next); });
    const insert = sqlNode && /^["`](\s*INSERT INTO (\w+) \()([^)]*)(\) VALUES \()([^)]*)\)/.exec(sqlNode.getText()); if (insert) { const names = insert[3].split(/,\s*/), values = insert[5].split(/,\s*/), rest = sqlNode.getText().slice(insert[0].length);
      names.forEach((name, k) => { const column = required.get(insert[2])?.get(name), n = Number(/^\$(\d+)$/.exec(values[k])?.[1]); if (!column) return; if (column.notNull && n && args[n - 1]) add('NULL into a NOT NULL column', args[n - 1].getStart(), args[n - 1].getEnd(), 'null');
        if (column.required && values.every((v, i) => v === `$${i + 1}`) && !/\$\d/.test(rest)) { const keep = list => list.filter((_, i) => i !== k); add('required column left out of an INSERT', sqlNode.getStart() + 1 + insert[1].length, args.at(-1).getEnd(), `${keep(names).join(', ')}${insert[4]}${keep(values).map((_, i) => `$${i + 1}`).join(', ')})${rest}${source.text.slice(sqlNode.getEnd(), args[0].getStart())}${keep(args.map(a => a.getText())).join(', ')}`); } }); }
    ts.forEachChild(node, visitA);
  };
  const callName = n => (n && ts.isCallExpression(n) ? (ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText()) : null);
  const visitB = node => {
    if (literal(node)) { const tag = wholeOf(node).parent; if (ts.isTaggedTemplateExpression(tag) && tag.tag.getText().startsWith('sql')) words(node); }
    if (ts.isTemplateSpan(node) && ts.isTaggedTemplateExpression(node.parent.parent) && node.parent.parent.tag.getText().startsWith('sql')) { const other = otherType(node.expression); if (other) add('value of the wrong type', node.expression.getStart(), node.expression.getEnd(), other); }
    if (drizzleTable(node) && !ts.isImportSpecifier(node.parent)) { if (/^(from|insert|update|delete|leftJoin|innerJoin|columnsOf)$/.test(callName(node.parent))) add('misspelled table', node.getStart(), node.getEnd(), typo(node.text)); }
    if (ts.isPropertyAccessExpression(node) && columns.has(node.name.text) && (drizzleTable(node.expression) || /^(other|p)$/.test(node.expression.getText()))) add('misspelled column', node.name.getStart(), node.name.getEnd(), typo(node.name.text));
    if (ts.isBindingElement(node) && columns.has((node.propertyName ?? node.name).getText()) && drizzleTable(node.parent.parent.initializer ?? node)) { const n = (node.propertyName ?? node.name).getText(); add('misspelled column', node.getStart(), node.getEnd(), `${typo(n)}: ${node.name.getText()}`); }
    const comparison = ts.isCallExpression(node) && /^(eq|ne|gt|gte|lt|lte)$/.test(callName(node)); if (comparison) { const v = node.arguments[1], other = otherType(v); if (other) add('value of the wrong type', v.getStart(), v.getEnd(), other); }
    if (ts.isObjectLiteralExpression(node)) { const use = inQuery(node), table = use?.table, select = use?.method === 'select' || use?.method === 'returning'; const own = node.properties.filter(p => p.name && columns.has(p.name.getText()) && (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)));
      if (use) own.forEach((p, i) => { const name = p.name.getText(), short = ts.isShorthandPropertyAssignment(p), value = short ? p.name : p.initializer, next = own[i + 1], column = required.get(table)?.get(name);
        if (select) { if (own.length > 1) { const all = [...node.properties], at = all.indexOf(p), n = all[at + 1]; add('column missing from SELECT', p.getStart(), n ? n.getStart() : p.getEnd(), ''); } return; }
        add('misspelled column', p.getStart(), short ? p.getEnd() : p.name.getEnd(), short ? `${typo(name)}: ${name}` : typo(name)); const other = otherType(value); if (other) add('value of the wrong type', p.getStart(), p.getEnd(), `${name}: ${other}`);
        if (use.method === 'values' && column?.notNull) add('NULL into a NOT NULL column', p.getStart(), p.getEnd(), `${name}: null`); if (use.method === 'values' && column?.required) { const all = [...node.properties], n = all[all.indexOf(p) + 1]; add('required column left out of an INSERT', p.getStart(), n ? n.getStart() : p.getEnd(), ''); }
        if (next) { const text = x => (ts.isShorthandPropertyAssignment(x) ? x.name.getText() : x.initializer.getText()); if (text(p) !== text(next)) add('two values swapped', p.getStart(), next.getEnd(), `${name}: ${text(next)}, ${next.name.getText()}: ${text(p)}`); } }); }
    ts.forEachChild(node, visitB);
  };
  /** Is this object handed to values(), set(), select() or returning()? Follows a const, a return value typed as the insert row, and onConflictDoUpdate({ set }) */
  function inQuery(node) {
    const chainTable = call => { let n = call; for (let i = 0; i < 12 && n; i++) { if (ts.isCallExpression(n) && /^(insert|update|from|delete)$/.test(callName(n)) && n.arguments[0]) return n.arguments[0].getText(); n = ts.isCallExpression(n) ? n.expression : ts.isPropertyAccessExpression(n) ? n.expression : null; } return null; };
    let n = node.parent; while (n && (ts.isParenthesizedExpression(n) || ts.isAsExpression(n))) n = n.parent;
    if (ts.isCallExpression(n) && /^(values|set|select|returning)$/.test(callName(n))) return { method: callName(n), table: chainTable(n) };
    if (ts.isPropertyAssignment(n) && n.name.getText() === 'set') return { method: 'set', table: null };
    if (ts.isVariableDeclaration(n) && /^(RESTORED|COLUMNS)$/.test(n.name.getText())) return { method: n.name.getText() === 'COLUMNS' ? 'select' : 'set', table: null }; // constants used by several queries
    if (ts.isArrowFunction(n) && n.type?.getText() === 'AuditEvent') return { method: 'values', table: 'audit_log' };
    if (ts.isCallExpression(n) && /^(setWorkspace|update)$/.test(callName(n)) && !drizzleTable(n.arguments[0])) return { method: 'set', table: null }; // the module's own helper around .set()
    return null;
  }
  (option === 'A' ? visitA : visitB)(source); return out;
}

const results = [], pg = await openPg(db.pool);
// Unseen: three production modules that the checker was never adjusted to, still with ? and therefore through the translator
const UNSEEN = ['join', 'human-intros', 'force-stop'];
for (const option of (process.env.EVAL_OPTIONS || 'A,B,B rc,unseen').split(',')) for (const name of option === 'unseen' ? UNSEEN : MODULES) {
  const file = path.join(HERE, { A: 'queries/a', B: 'queries/b', 'B rc': 'rc/queries', unseen: '../../src' }[option], name + '.ts'), sqlText = option === 'A' || option === 'unseen', original = fs.readFileSync(file, 'utf8').replace(/^\/\/ @ts-nocheck.*\n/, ''); let text = original, version = 0;
  const service = ts.createLanguageService({ getScriptFileNames: () => [file], getScriptVersion: f => (path.resolve(f) === file ? String(version) : '0'), getScriptSnapshot: f => (path.resolve(f) === file ? ts.ScriptSnapshot.fromString(text) : fs.existsSync(f) ? ts.ScriptSnapshot.fromString(fs.readFileSync(f, 'utf8')) : undefined), getCurrentDirectory: () => path.dirname(file), getCompilationSettings: () => OPTIONS, getDefaultLibFileName: o => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories });
  const compile = () => service.getSyntacticDiagnostics(file).length + service.getSemanticDiagnostics(file).length, sql = async () => (sqlText ? new Set((await checkSources(service.getProgram(), [file], pg, { translate: option === 'unseen' ? queryToPg : undefined })).problems.map(p => p.message)) : new Set());
  if (compile()) throw new Error(`${option} ${name} does not compile unchanged`); const known = await sql(); if (known.size) throw new Error([...known].join());
  const list = mistakes(service.getProgram().getSourceFile(file), service.getProgram().getTypeChecker(), sqlText ? 'A' : 'B').filter((_, i) => i % EVERY === 0);
  for (const m of list) { text = original.slice(0, m.start) + m.text + original.slice(m.end); version++; const compiler = compile() > 0; results.push({ option, module: name, kind: m.kind, line: original.slice(0, m.start).split('\n').length, change: `${original.slice(m.start, m.end).replace(/\s+/g, ' ').slice(0, 70)} -> ${m.text.replace(/\s+/g, ' ').slice(0, 70)}`, compiler, checker: sqlText ? (await sql()).size > 0 : null }); }
  console.log(option, name, list.length); service.dispose();
}
pg.close(); await db.close();
const table = {}; for (const r of results) { const t = (table[r.kind] ??= {}), k = r.option; if (k === 'unseen') { (t['unseen + checker'] ??= [0, 0])[1]++; t['unseen + checker'][0] += r.compiler || r.checker; continue; } (t[k] ??= [0, 0])[1]++; t[k][0] += r.compiler; if (k === 'A') { (t['A + checker'] ??= [0, 0])[1]++; t['A + checker'][0] += r.compiler || r.checker; } }
const MAIN = k => !/swapped|missing \(cannot/.test(k), total = {}; for (const [k, t] of Object.entries(table)) if (MAIN(k)) for (const [o, [a, b]] of Object.entries(t)) { (total[o] ??= [0, 0])[0] += a; total[o][1] += b; }
const show = t => Object.fromEntries(['A', 'A + checker', 'B', 'B rc', 'unseen + checker'].map(o => [o, t[o] ? `${t[o][0]} of ${t[o][1]} (${Math.round(100 * t[o][0] / t[o][1])}%)` : '—']));
const lines = Object.fromEntries([...Object.entries(table).filter(([k]) => MAIN(k)), ['TOGETHER', total], ...Object.entries(table).filter(([k]) => !MAIN(k))].map(([k, t]) => [k, show(t)])); console.table(lines);
save('mistakes.json', { table: lines, missed: results.filter(r => !r.compiler && !r.checker), mistakes: results });
