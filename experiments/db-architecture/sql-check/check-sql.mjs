// D plus a checker: finds the SQL text in src/ with the TypeScript compiler, prepares it against schema.sql in node:sqlite,
// and compares it with the arguments and the row type next to it. Nothing is executed. No new package.
//   node sql-check/check-sql.mjs [--root <checkout>] [--list] [--pg <url>]   exit 1 when a statement is wrong; --pg also prepares every text on PostgreSQL
// Exported as checkSources() so that types/mutations.mjs can check changed text.
import fs from 'node:fs'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url'; import ts from 'typescript';

const START = /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b(?=\s)|^\s*(NOT )?EXISTS\s*\(/;
const runnable = text => (/^\s*(NOT )?EXISTS/.test(text) ? `SELECT ${text}` : text); // a condition handed to another function
const MAX_VARIANTS = 32;
class Unknown extends Error {}

/** Every text an expression can have, with constants, ?: and .map(() => '?').join() worked out. Throws Unknown when a part is only known at run time */
function textsOf(node, checker, depth = 0) {
  if (depth > 12) throw new Unknown('too deep');
  const go = n => textsOf(n, checker, depth + 1);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return go(node.expression);
  if (ts.isNumericLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((done, span) => cross(done, go(span.expression), span.literal.text), [node.head.text]);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return cross(go(node.left), go(node.right));
  if (ts.isConditionalExpression(node)) return [...new Set([...go(node.whenTrue), ...go(node.whenFalse)])];
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return [...new Set([...go(node.left), ...go(node.right)])];
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') { // ids.map(() => '?').join(',') and [...].join(' ')
    const list = node.expression.expression, glue = node.arguments[0] ? go(node.arguments[0])[0] : ',';
    if (ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement)) return list.elements.map(go).reduce((done, next) => cross(done.length ? done.map(d => d + glue) : [''], next), []);
    if (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === 'map' && ts.isArrowFunction(list.arguments[0]) && !ts.isBlock(list.arguments[0].body)) return go(list.arguments[0].body).map(one => one + glue + one);
  }
  const symbol = (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && resolve(checker.getSymbolAtLocation(node), checker), declared = symbol?.valueDeclaration;
  if (declared && ts.isVariableDeclaration(declared) && declared.initializer && ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) return go(declared.initializer);
  if (declared && ts.isPropertyAssignment(declared)) return go(declared.initializer);
  const type = checker.getTypeAtLocation(node); // a parameter typed "id" | "clear_id"
  if (type.isStringLiteral()) return [type.value];
  if (type.isUnion() && type.types.every(t => t.isStringLiteral())) return type.types.map(t => t.value);
  throw new Unknown(node.getText().slice(0, 60));
}
const resolve = (symbol, checker) => (symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
function cross(a, b, tail = '') { const out = a.flatMap(x => b.map(y => x + y + tail)); if (out.length > MAX_VARIANTS) throw new Unknown('too many variants'); return out; }
const placeholders = sql => (sql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*/g, '').match(/\?/g) || []).length;

/** The arguments written next to the text: db.get(sql, a, b) or [sql, [a, b]]. null when they are only known at run time */
function argumentsOf(node) {
  let at = node; while (ts.isParenthesizedExpression(at.parent)) at = at.parent; const parent = at.parent;
  const plain = list => (list.some(ts.isSpreadElement) ? null : list.length);
  if (ts.isCallExpression(parent) && parent.arguments[0] === at && ts.isPropertyAccessExpression(parent.expression) && /^(get|all|run)$/.test(parent.expression.name.text)) return { count: plain(parent.arguments.slice(1)), call: parent };
  if (ts.isArrayLiteralExpression(parent) && parent.elements[0] === at && parent.elements.length === 2 && ts.isArrayLiteralExpression(parent.elements[1])) return { count: plain([...parent.elements[1].elements]) };
  return {};
}
const partOfLarger = node => { const p = node.parent; return ts.isTemplateSpan(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken) || ((ts.isConditionalExpression(p) || ts.isParenthesizedExpression(p)) && partOfLarger(p)); };
const topOf = node => { let n = node; while (ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken && n.parent.left === n) n = n.parent; return n; };

export function checkSources(program, files, schema) {
  const checker = program.getTypeChecker(), db = new DatabaseSync(':memory:'); db.exec(schema);
  const nullable = new Map(); for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) for (const c of db.prepare('SELECT name, "notnull" AS n, pk FROM pragma_table_info(?)').all(name)) nullable.set(`${name}.${c.name}`, !c.n && !c.pk);
  const problems = [], unknown = [], good = new Map(); let statements = 0, checkedTypes = 0;
  for (const file of files) {
    const source = program.getSourceFile(file); if (!source) throw new Error('not in program: ' + file);
    const report = (node, message) => problems.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, message });
    const visit = node => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && START.test(ts.isTemplateExpression(node) ? node.head.text : node.text) && !partOfLarger(node) || (ts.isTemplateExpression(node) && !node.head.text && !partOfLarger(node) && startsWithSql(node))) {
        const whole = topOf(node); statements++;
        try { check(whole, textsOf(whole, checker)); } catch (e) { if (!(e instanceof Unknown)) throw e; unknown.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, why: e.message }); }
      }
      ts.forEachChild(node, visit);
    };
    const startsWithSql = node => { try { return START.test(textsOf(node.templateSpans[0].expression, checker)[0] + ' '); } catch { return false; } };
    const check = (node, texts) => {
      const { count, call } = argumentsOf(node);
      for (const text of texts) {
        let statement; try { statement = db.prepare(runnable(text)); } catch (e) { if (runnable(text) !== text && /^no such column: \w+\.\w+$/.test(e.message)) throw new Unknown('condition on an outer table'); report(node, e.message + (texts.length > 1 ? ` in: ${text.replace(/\s+/g, ' ').slice(0, 160)}` : '')); return; }
        good.set(runnable(text), { file, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
        if (count != null && texts.length === 1 && placeholders(text) !== count) report(node, `${placeholders(text)} placeholders, ${count} arguments`);
        const wanted = call?.typeArguments?.[0]; if (!wanted || !statement.columns) continue;
        checkedTypes++; const columns = new Map(statement.columns().map(c => [c.name, c]));
        for (const property of checker.getPropertiesOfType(checker.getTypeFromTypeNode(wanted))) {
          const column = columns.get(property.name); if (!column) { report(node, `the row type has "${property.name}", the SELECT does not`); continue; }
          const type = checker.getTypeOfSymbol(property), canBeNull = !!(type.flags & ts.TypeFlags.Null) || (type.isUnion() && type.types.some(t => t.flags & ts.TypeFlags.Null));
          if (!canBeNull && column.table && nullable.get(`${column.table}.${column.column}`)) report(node, `"${property.name}" can be NULL (${column.table}.${column.column}), the row type says it cannot`);
          const base = { TEXT: 'string', INTEGER: 'number', BIGINT: 'number' }[column.type]; if (base && !checker.typeToString(checker.getNonNullableType(type)).split(' | ').every(t => t === base || (base === 'string' && /^"/.test(t)))) report(node, `"${property.name}" is ${base}, the row type says ${checker.typeToString(type)}`);
        }
      }
    };
    visit(source);
  }
  return { statements, checkedTypes, problems, unknown, good };
}
export function programFor(root, extra = {}) {
  const src = path.join(root, 'src'), files = fs.readdirSync(src).filter(f => /\.(js|ts)$/.test(f) && !/\.d\.ts$|^db-tables/.test(f)).map(f => path.join(src, f));
  return { files, program: ts.createProgram([...files, ...(extra.files ?? [])], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'] }, extra.host) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--root'), root = path.resolve(at > 0 ? process.argv[at + 1] : fileURLToPath(new URL('../../..', import.meta.url))), begun = performance.now();
  const { files, program } = programFor(root), r = checkSources(program, files, fs.readFileSync(path.join(root, 'src/schema.sql'), 'utf8'));
  for (const p of r.problems) console.log(`${path.relative(root, p.file)}:${p.line} ${p.message}`);
  if (process.argv.includes('--list')) for (const u of r.unknown) console.log(`  not checked ${path.relative(root, u.file)}:${u.line} ${u.why}`);
  const pgAt = process.argv.indexOf('--pg'); let pgBad = null;
  if (pgAt > 0) { // the same texts, translated by the production translator, prepared on a real PostgreSQL
    const { openPgDb, assertTestPgUrl } = await import(path.join(root, 'src/db-pg.js')), { queryToPg } = await import(path.join(root, 'src/sql-pg.js')), { default: pg } = await import('pg');
    const url = assertTestPgUrl(process.argv[pgAt + 1]), schema = 'sql_check'; await (await openPgDb(url, { schema, legacyProjects: false })).close();
    const client = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` }); await client.connect(); pgBad = [];
    for (const [text, at] of r.good) { try { await client.query('PREPARE s AS ' + queryToPg(text).text.replace(/;\s*$/, '')); await client.query('DEALLOCATE s'); } catch (e) { pgBad.push(`${path.relative(root, at.file)}:${at.line} ${e.message}`); } }
    await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end(); for (const line of pgBad) console.log('  PostgreSQL ' + line);
  }
  console.log(JSON.stringify({ ...(pgBad && { preparedOnPostgres: r.good.size, postgresProblems: pgBad.length }), statements: r.statements, checked: r.statements - r.unknown.length, notChecked: r.unknown.length, rowTypesChecked: r.checkedTypes, problems: r.problems.length, seconds: ((performance.now() - begun) / 1000).toFixed(1) }));
  process.exitCode = r.problems.length ? 1 : 0;
}
