// The PostgreSQL-only SQL checker for option A. TypeScript finds the SQL text and the values next to it; PostgreSQL itself answers everything about the SQL:
//   Describe (what PREPARE does, plus result names and the table column behind each result) and EXPLAIN (GENERIC_PLAN, VERBOSE), PostgreSQL 16+.
// No SQL is parsed here and nothing is executed. node mistakes/check-pg.mjs [folder …] | --legacy (today's src/, through src/sql-pg.js)
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url'; import ts from 'typescript';
const START = /^\s*(--[^\n]*\n\s*)*(SELECT|INSERT|UPDATE|DELETE|WITH)\b|^\s*\(?\s*(NOT )?EXISTS\s*\(/, MAX_VARIANTS = 32;
class Unknown extends Error {}

// ---------- 1. every text an expression can have: a list of parts, a string or { arg: the value behind this placeholder }
const cross = (a, b) => { const out = a.flatMap(x => b.map(y => [...x, ...y])); if (out.length > MAX_VARIANTS) throw new Unknown('too many variants'); return out; };
function textsOf(node, checker, depth = 0) {
  if (depth > 12) throw new Unknown('too deep');
  const go = n => textsOf(n, checker, depth + 1), aliasOf = n => checker.getTypeAtLocation(n).aliasSymbol?.name;
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [[node.text]];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return go(node.expression);
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((done, span) => cross(cross(done, go(span.expression)), [[span.literal.text]]), [[node.head.text]]);
  if (ts.isConditionalExpression(node)) return [...go(node.whenTrue), ...go(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return cross(go(node.left), go(node.right));
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return [...go(node.left), ...go(node.right)];
  if (ts.isCallExpression(node) && aliasOf(node.expression) === 'Bind') return [[{ arg: node.arguments[0] }]]; // $(value)
  if (ts.isCallExpression(node) && node.arguments.length === 1 && aliasOf(node.arguments[0]) === 'Bind') { // condition($): written here, or handed in and then checked where it is written
    const made = declaredBy(node.expression, checker); return made && ts.isArrowFunction(made) && !ts.isBlock(made.body) ? go(made.body) : [['TRUE']];
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') { // ids.map(() => '?').join(',') and [...].join(' ')
    const list = node.expression.expression, glue = node.arguments[0] ? go(node.arguments[0])[0] : [','];
    if (ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement)) return list.elements.map(go).reduce((done, next) => cross(done.length ? cross(done, [glue]) : [[]], next), []);
    if (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === 'map' && ts.isArrowFunction(list.arguments[0]) && !ts.isBlock(list.arguments[0].body)) return go(list.arguments[0].body).map(one => [...one, ...glue, ...one]);
  }
  const initializer = declaredBy(node, checker); if (initializer) return go(initializer);
  const type = checker.getTypeAtLocation(node), types = type.isUnion() ? type.types : [type]; if (types.every(t => t.isStringLiteral())) return types.map(t => [t.value]); // a parameter typed "id" | "clear_id"
  throw new Unknown(node.getText().slice(0, 60));
}
/** The value of a const or of a property of a constant object */
function declaredBy(node, checker) {
  const found = (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && checker.getSymbolAtLocation(node), symbol = found && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found, d = symbol?.valueDeclaration;
  return d && ((ts.isVariableDeclaration(d) && ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) || ts.isPropertyAssignment(d)) ? d.initializer : null;
}
/** What a TypeScript value can be; null = not known */
function kindsOf(type) {
  const F = ts.TypeFlags, kinds = new Set();
  for (const t of type.isUnion() ? type.types : [type]) { if (t.flags & (F.Any | F.Unknown | F.TypeParameter)) return null; kinds.add(t.flags & F.StringLike ? 'string' : t.flags & F.NumberLike ? 'number' : t.flags & F.BooleanLike ? 'boolean' : t.flags & (F.Null | F.Undefined | F.Void) ? 'null' : 'object'); }
  return kinds;
}

// ---------- 2. what PostgreSQL says about a statement
const KIND = { 25: 'string', 1043: 'string', 20: 'number', 23: 'number', 1700: 'number', 16: 'number', 17: 'object', 1009: 'object', 1016: 'object' }; // as src/db-pg-core.js returns them
export async function openPg(pool) {
  const client = await pool.connect(), columns = new Map(), cache = new Map(); // table oid → its columns in the order of an INSERT plan
  for (const c of (await client.query("SELECT a.attrelid AS t, c.relname, a.attnum, a.attname, a.attnotnull AND c.relkind = 'r' AS required FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 3")).rows) for (const key of [Number(c.t), c.relname]) columns.set(key, [...(columns.get(key) ?? []), c]);
  const describe = text => new Promise((done, fail) => client.query({ // pg's Submittable: Parse + Describe + Sync, no Execute
    submit(connection) { this.on = m => { this.params = m.dataTypeIDs; }; this.connection = connection; connection.once('parameterDescription', this.on); connection.parse({ text }); connection.describe({ type: 'S' }); connection.sync(); },
    handleRowDescription(m) { this.fields = m.fields; }, handleError(e) { this.error = e; this.connection.removeListener('parameterDescription', this.on); fail(e); }, handleReadyForQuery() { if (!this.error) done({ params: this.params ?? [], fields: this.fields ?? [] }); }, handleCommandComplete() {}, handleEmptyQuery() {} }));
  async function ask(text) {
    const { params, fields } = await describe(text), plan = (await client.query(`EXPLAIN (GENERIC_PLAN, VERBOSE, FORMAT JSON) ${text}`)).rows[0]['QUERY PLAN'][0].Plan, writes = [], missing = [], outer = new Set();
    const aliases = p => [p.Alias, ...(p.Plans ?? []).flatMap(aliases)];
    (function walk(p) {
      const side = { Left: ['Inner'], Right: ['Outer'], Full: ['Inner', 'Outer'] }[p['Join Type']]; for (const child of p.Plans ?? []) { if (side?.includes(child['Parent Relationship'])) aliases(child).forEach(a => outer.add(a)); walk(child); }
      if (p.Operation !== 'Insert') return; const target = columns.get(p['Relation Name']);
      const named = /\bINTO\s+\w+\s*\(([^)]*)\)/i.exec(text)?.[1].split(/\s*,\s*/) ?? [];
      p.Plans.find(c => c['Parent Relationship'] === 'Outer').Output?.forEach((value, i) => { const column = target[i], n = /^\$(\d+)$/.exec(value)?.[1]; if (n) writes[n - 1] = column; if (column.required && /^NULL::/.test(value) && !named.includes(column.attname)) missing.push(`${p['Relation Name']}.${column.attname}`); });
    })(plan);
    const table = columns.get(plan['Relation Name']); // an UPDATE plan does not name its columns; "name = $1" does
    if (table) for (const [, name, n] of text.replace(/\bWHERE\b[\s\S]*$/i, '').matchAll(/(\w+)\s*=\s*\$(\d+)/g)) writes[n - 1] ??= table.find(c => c.attname === name);
    const top = plan.Output ?? []; return { params, writes, missing, fields: fields.map((f, i) => { const origin = columns.get(f.tableID)?.find(c => c.attnum === f.columnID); return { name: f.name, kind: KIND[f.dataTypeID], why: origin && !origin.required ? `${origin.relname}.${origin.attname}` : outer.has(/^"?(\w+)"?\./.exec(top[i])?.[1]) ? 'LEFT JOIN' : plan.Strategy === 'Plain' && /^(min|max|sum|avg)\(/.test(top[i]) ? 'no rows' : null }; }) };
  }
  return { ask: text => { if (!cache.has(text)) cache.set(text, ask(text).catch(error => ({ error }))); return cache.get(text); }, close: () => client.release() };
}

// ---------- 3. compare
export async function checkSources(program, files, pg, { translate } = {}) {
  const checker = program.getTypeChecker(), problems = [], unknown = []; let statements = 0, queue = Promise.resolve();
  for (const file of files) {
    const source = program.getSourceFile(file), seen = new Set(), line = node => source.getLineAndCharacterOfPosition(node.getStart()).line + 1, done = new Set();
    const report = (node, message) => { const key = line(node) + message; if (!done.has(key)) { done.add(key); problems.push({ file, line: line(node), message }); } };
    const starts = node => { try { return textsOf(node, checker).some(t => START.test(t[0]?.arg ? '' : t.join(''))); } catch { let n = node; while (ts.isBinaryExpression(n) || ts.isParenthesizedExpression(n)) n = n.left ?? n.expression; return START.test(ts.isTemplateExpression(n) ? n.head.text : ts.isStringLiteralLike(n) ? n.text : ''); } };
    async function check(node, args, wanted) {
      statements++; let variants; try { variants = textsOf(node, checker); } catch (e) { if (!(e instanceof Unknown)) throw e; unknown.push({ file, line: line(node), why: e.message }); return; }
      for (const parts of variants) {
        const bound = parts.filter(p => p.arg).map(p => p.arg); let n = 0, text = parts.map(p => (p.arg ? `$${++n}` : p)).join(''), arrays = [];
        if (translate) ({ text, arrays } = translate(text)); if (/^\s*\(?\s*(NOT )?EXISTS/.test(text)) text = 'SELECT 1 WHERE ' + text;
        const pgSays = await pg.ask(text.replace(/;\s*$/, '')); if (pgSays.error) { if (!args && /at end of input|missing FROM-clause/.test(pgSays.error.message)) unknown.push({ file, line: line(node), why: 'part of a statement' }); else report(node, pgSays.error.message + (variants.length > 1 ? ` in: ${text.replace(/\s+/g, ' ').slice(0, 120)}` : '')); continue; }
        for (const column of pgSays.missing) report(node, `INSERT leaves out ${column}, which has no default`);
        const given = bound.length ? bound : args, spread = given?.findIndex(ts.isSpreadElement) ?? -1, values = spread < 0 ? given : given.slice(0, spread); if (values) { // after ...rest the positions are not known
          if (spread < 0 && values.length !== pgSays.params.length) { if (variants.length === 1) report(node, `${pgSays.params.length} parameters, ${values.length} values`); }
          else values.forEach((value, i) => { const kinds = kindsOf(checker.getTypeAtLocation(value)), kind = KIND[pgSays.params[i]], column = pgSays.writes[i]; if (!kinds || arrays.includes(i)) return;
            const wrong = [...kinds].filter(k => k !== 'null' && kind && k !== kind && !(k === 'object' && !file.endsWith('.ts'))); if (wrong.length) report(value, `$${i + 1} is ${kind}, the value can be ${wrong.join(' or ')}`);
            if (column?.required && kinds.has('null') && file.endsWith('.ts')) report(value, `${column.attname} cannot be NULL, the value can be`); });
        }
        if (wanted) for (const property of checker.getPropertiesOfType(checker.getTypeFromTypeNode(wanted))) {
          const field = pgSays.fields.find(f => f.name === property.name), kinds = kindsOf(checker.getTypeOfSymbol(property)); if (!field) { report(node, `the row type has "${property.name}", the statement does not return it`); continue; } if (!kinds) continue;
          if (field.why && !kinds.has('null')) report(node, `"${property.name}" can be NULL (${field.why}), the row type says it cannot`); if (field.kind && [...kinds].some(k => k !== 'null' && k !== field.kind)) report(node, `"${property.name}" is ${field.kind}, the row type says ${[...kinds].join(' | ')}`);
        }
      }
    }
    const otherEngine = node => { for (let n = node; n.parent; n = n.parent) { const p = n.parent, c = (ts.isConditionalExpression(p) || ts.isIfStatement(p)) && (p.condition ?? p.expression).getText(); if (c && /postgres/.test(c) && (p.whenFalse ?? p.elseStatement) === n) return true; } return false; };
    (function visit(node) {
      const call = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(get|all|run)$/.test(node.expression.name.text) && /\b(db|raw)$/.test(node.expression.expression.getText()) && node.arguments[0], pair = ts.isArrayLiteralExpression(node) && node.elements.length === 2 && node.elements[0];
      const text = call || pair, whole = !text && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) && !seen.has(node) && node;
      if ((text || whole) && !otherEngine(node) && starts(text || whole)) { (function mark(n) { seen.add(n); ts.forEachChild(n, mark); })(text || whole); const args = call ? [...node.arguments.slice(1)] : pair && ts.isArrayLiteralExpression(node.elements[1]) ? [...node.elements[1].elements] : null; queue = queue.then(() => check(text || whole, args, call && node.typeArguments?.[0])); }
      ts.forEachChild(node, visit);
    })(source);
  }
  await queue; return { statements, problems, unknown };
}
export const OPTIONS = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'] };

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { nativeDb, ROOT, HERE, save } = await import('../lib/lab.mjs'), legacy = process.argv.includes('--legacy'), begun = performance.now(), named = process.argv.slice(2).filter(a => !a.startsWith('--')), dirs = legacy ? [path.join(ROOT, 'src')] : named.length ? named : [path.join(HERE, 'queries/a')];
  const files = dirs.flatMap(d => fs.readdirSync(d).filter(f => /\.(js|ts)$/.test(f) && !/\.d\.ts$|^db-|^sql-pg|^migrations\.js/.test(f)).map(f => path.join(d, f)));
  const translate = legacy ? (await import('../../../src/sql-pg.js')).queryToPg : undefined, db = await nativeDb(process.env.EVAL_PG ?? 'pg16', { max: 1 }), pg = await openPg(db.pool);
  const r = await checkSources(ts.createProgram(files, OPTIONS), files, pg, { translate }), show = p => `${path.relative(ROOT, p.file)}:${p.line}`; pg.close(); await db.close();
  for (const p of r.problems) console.log(`${show(p)} ${p.message}`); if (process.argv.includes('--list')) for (const u of r.unknown) console.log(`  not checked ${show(u)} ${u.why}`);
  const summary = { statements: r.statements, notChecked: r.unknown.length, problems: r.problems.length, seconds: ((performance.now() - begun) / 1000).toFixed(1) }; console.log(JSON.stringify(summary));
  save(`checker-${legacy ? 'src' : 'ported'}.json`, { ...summary, problems: r.problems.map(p => `${show(p)} ${p.message}`), notChecked: r.unknown.map(u => `${show(u)} ${u.why}`) }); process.exitCode = r.problems.length ? 1 : 0;
}
