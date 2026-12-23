// D plus a checker: finds the SQL text in src/ with the TypeScript compiler, prepares it against schema.sql in node:sqlite,
// and compares it with the arguments and the row type next to it. Nothing is executed. No new package.
//   node sql-check/check-sql.mjs [--root <checkout>] [--list] [--pg <url>]   exit 1 when a statement is wrong
// Exported as checkSources() so that types/mutations.mjs can check changed text.
import fs from 'node:fs'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite'; import { fileURLToPath } from 'node:url'; import ts from 'typescript';
import { readSql } from './read-sql.mjs';

const START = /^\s*(--[^\n]*\n\s*)*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b(?=\s)|^\s*(NOT )?EXISTS\s*\(/;
const SKIP = /^(db-pg|db-pg-core|sql-pg|migrations)\.js$/; // PostgreSQL's own SQL and the migration table
const runnable = text => (/^\s*(NOT )?EXISTS/.test(text) ? `SELECT ${text}` : text); // a condition handed to another function
const MAX_VARIANTS = 32;
class Unknown extends Error {}

/** Every text an expression can have, with constants, ?: and .map(() => '?').join() worked out. Throws Unknown when a part is only known at run time */
function textsOf(node, checker, depth = 0) {
  if (depth > 12) throw new Unknown('too deep');
  const go = n => textsOf(n, checker, depth + 1);
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return go(node.expression);
  if (ts.isTemplateExpression(node)) return node.templateSpans.reduce((done, span) => cross(done, go(span.expression), span.literal.text), [node.head.text]);
  if (ts.isConditionalExpression(node)) return [...new Set([...go(node.whenTrue), ...go(node.whenFalse)])];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return cross(go(node.left), go(node.right));
  if (ts.isBinaryExpression(node) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return [...new Set([...go(node.left), ...go(node.right)])];
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'join') { // ids.map(() => '?').join(',') and [...].join(' ')
    const list = node.expression.expression, glue = node.arguments[0] ? go(node.arguments[0])[0] : ',';
    if (ts.isArrayLiteralExpression(list) && !list.elements.some(ts.isSpreadElement)) return list.elements.map(go).reduce((done, next) => cross(done.length ? done.map(d => d + glue) : [''], next), []);
    if (ts.isCallExpression(list) && ts.isPropertyAccessExpression(list.expression) && list.expression.name.text === 'map' && ts.isArrowFunction(list.arguments[0]) && !ts.isBlock(list.arguments[0].body)) return go(list.arguments[0].body).map(one => one + glue + one);
  }
  const found = (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) && checker.getSymbolAtLocation(node), symbol = found && found.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(found) : found, declared = symbol?.valueDeclaration;
  if (declared && ts.isVariableDeclaration(declared) && declared.initializer && ts.getCombinedNodeFlags(declared) & ts.NodeFlags.Const) return go(declared.initializer);
  if (declared && ts.isPropertyAssignment(declared)) return go(declared.initializer);
  const type = checker.getTypeAtLocation(node); // a parameter typed "id" | "clear_id"
  if (type.isStringLiteral()) return [type.value];
  if (type.isUnion() && type.types.every(t => t.isStringLiteral())) return type.types.map(t => t.value);
  throw new Unknown(node.getText().slice(0, 60));
}
function cross(a, b, tail = '') { const out = a.flatMap(x => b.map(y => x + y + tail)); if (out.length > MAX_VARIANTS) throw new Unknown('too many variants'); return out; }

/** What a value can be: null when TypeScript does not know */
function kindsOf(type) {
  const kinds = new Set(), F = ts.TypeFlags;
  for (const t of type.isUnion() ? type.types : [type]) {
    if (t.flags & (F.Any | F.Unknown | F.TypeParameter)) return null;
    kinds.add(t.flags & F.StringLike ? 'string' : t.flags & F.NumberLike ? 'number' : t.flags & F.BooleanLike ? 'boolean' : t.flags & (F.Null | F.Undefined | F.Void) ? 'null' : 'object');
  }
  return kinds;
}
const BASE = { TEXT: 'string', INTEGER: 'number', BIGINT: 'number' };

export function checkSources(program, files, schema) {
  const checker = program.getTypeChecker(), db = new DatabaseSync(':memory:'); db.exec(schema);
  const tables = new Map(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map(({ name }) => [name, new Map(db.prepare('SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?)').all(name).map(c => [c.name, { type: BASE[c.type], nullable: !c.notnull && !c.pk, required: !!c.notnull && c.dflt_value === null && !c.pk }]))]));
  const problems = [], unknown = [], good = new Map(); let statements = 0, checkedTypes = 0, checkedArguments = 0;
  for (const file of files) {
    const source = program.getSourceFile(file), typed = file.endsWith('.ts'), done = new Set(); if (!source) throw new Error('not in program: ' + file);
    const at = node => source.getLineAndCharacterOfPosition(node.getStart()).line + 1, report = (node, message) => { const key = at(node) + message; if (!done.has(key)) { done.add(key); problems.push({ file, line: at(node), message }); } };

    /** Prepares every variant. Returns [text, statement, what readSql() found] */
    const prepare = (node, expression) => {
      const out = [], texts = textsOf(expression, checker);
      for (const text of texts) {
        let statement; try { statement = db.prepare(runnable(text)); } catch (e) {
          if (e.message === 'incomplete input') throw new Unknown('part of a statement'); if (runnable(text) !== text && /^no such column: \w+\.\w+$/.test(e.message)) throw new Unknown('condition on an outer table');
          report(node, e.message + (texts.length > 1 ? ` in: ${text.replace(/\s+/g, ' ').slice(0, 160)}` : '')); continue;
        }
        good.set(runnable(text), { file, line: at(node) }); const sql = readSql(text, tables); out.push([text, statement, sql]);
        for (const insert of sql.inserts) for (const [name, column] of tables.get(insert.table) ?? []) if (column.required && !insert.columns.includes(name)) report(node, `INSERT INTO ${insert.table} leaves out "${name}", which has no default`);
      }
      return { out, variants: texts.length };
    };
    const compareArguments = (node, { out, variants }, args) => {
      if (args.some(ts.isSpreadElement)) return;
      for (const [, , sql] of out) {
        if (sql.params.length !== args.length) { if (variants === 1) report(node, `${sql.params.length} placeholders, ${args.length} arguments`); continue; }
        sql.params.forEach((column, i) => {
          const kinds = column?.type && kindsOf(checker.getTypeAtLocation(args[i])); if (!kinds) return; checkedArguments++;
          const wrong = [...kinds].filter(k => k !== 'null' && k !== column.type && !(k === 'object' && !typed)); if (wrong.length) report(args[i], `${column.name} is ${column.type}, the argument can be ${wrong.join(' or ')}`);
          if (typed && column.write && !column.nullable && kinds.has('null')) report(args[i], `${column.name} cannot be NULL, the argument can be`);
        });
      }
    };
    const compareRow = (node, { out }, wanted) => {
      const properties = checker.getPropertiesOfType(checker.getTypeFromTypeNode(wanted)); checkedTypes++;
      for (const [, statement, sql] of out) {
        const columns = statement.columns?.() ?? []; if (!columns.length) continue;
        for (const property of properties) {
          const i = columns.findIndex(c => c.name === property.name), column = columns[i]; if (!column) { report(node, `the row type has "${property.name}", the SELECT does not`); continue; }
          const kinds = kindsOf(checker.getTypeOfSymbol(property)); if (!kinds) continue; const origin = column.table && tables.get(column.table)?.get(column.column), item = sql.items?.[i];
          const nullable = origin?.nullable || item?.outer || (column.table && sql.outerTables.has(column.table)) || item?.emptyIsNull, base = origin?.type ?? (item?.count ? 'number' : null);
          if (nullable && !kinds.has('null')) report(node, `"${property.name}" can be NULL${origin?.nullable ? ` (${column.table}.${column.column})` : item?.emptyIsNull ? ' (no rows)' : ' (LEFT JOIN)'}, the row type says it cannot`);
          if (base && [...kinds].some(k => k !== 'null' && k !== base)) report(node, `"${property.name}" is ${base}, the row type says ${[...kinds].join(' | ')}`);
        }
      }
    };
    const isPg = node => { for (let n = node; n.parent; n = n.parent) if ((ts.isConditionalExpression(n.parent) && n.parent.whenTrue === n && /postgres/.test(n.parent.condition.getText())) || (ts.isIfStatement(n.parent) && n.parent.thenStatement === n && /postgres/.test(n.parent.expression.getText()))) return true; return false; };
    const attempt = (node, work) => { try { work(); return true; } catch (e) { if (!(e instanceof Unknown)) throw e; unknown.push({ file, line: at(node), why: e.message }); return false; } };
    const starts = node => { const n = ts.isBinaryExpression(node) ? node.left : node; if (ts.isStringLiteralLike(n)) return START.test(n.text + ' '); if (!ts.isTemplateExpression(n)) return ts.isBinaryExpression(n) || ts.isParenthesizedExpression(n) ? starts(n.expression ?? n) : false; if (n.head.text.trim()) return START.test(n.head.text); try { return textsOf(n.templateSpans[0].expression, checker).some(t => START.test(t + ' ')); } catch { return false; } };
    const seen = new Set();
    const visit = node => {
      // db.get(sql, a, b), including a constant or an expression as the text
      const call = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(get|all|run)$/.test(node.expression.name.text) && /\b(db|raw)$/.test(node.expression.expression.getText()) && node.arguments[0];
      const pair = ts.isArrayLiteralExpression(node) && node.elements.length === 2 && ts.isArrayLiteralExpression(node.elements[1]) && node.elements[0]; // [sql, [a, b]]
      const text = call || pair;
      if (text && !isPg(node) && (starts(text) || (ts.isIdentifier(text) && constantSql(text)))) {
        seen.add(text); statements++; attempt(text, () => { const prepared = prepare(text, text); compareArguments(text, prepared, call ? node.arguments.slice(1) : [...node.elements[1].elements]); if (call && node.typeArguments?.[0]) compareRow(text, prepared, node.typeArguments[0]); });
      } else if (!seen.has(node) && !insideText(node) && (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) && starts(node) && !isPg(node)) { statements++; attempt(node, () => prepare(node, node)); }
      ts.forEachChild(node, visit);
    };
    const constantSql = id => { try { return textsOf(id, checker).some(t => START.test(t + ' ')); } catch { return false; } };
    const insideText = node => { const p = node.parent; if (!p) return false; return seen.has(p) || ts.isTemplateSpan(p) || (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.PlusToken) || ((ts.isConditionalExpression(p) || ts.isParenthesizedExpression(p)) && (seen.has(p) || insideText(p))); };
    ts.forEachChild(source, visit);
  }
  return { statements, checkedTypes, checkedArguments, problems, unknown, good };
}
export function programFor(root) {
  const src = path.join(root, 'src'), files = fs.readdirSync(src).filter(f => /\.(js|ts)$/.test(f) && !/\.d\.ts$|^db-tables/.test(f) && !SKIP.test(f)).map(f => path.join(src, f));
  return { files, program: ts.createProgram(files, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, checkJs: false, noEmit: true, strict: true, skipLibCheck: true, allowImportingTsExtensions: true, types: [], lib: ['lib.es2022.d.ts', 'lib.webworker.d.ts'] }) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const option = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; }, root = path.resolve(option('--root') ?? fileURLToPath(new URL('../../..', import.meta.url))), begun = performance.now();
  const { files, program } = programFor(root), r = checkSources(program, files, fs.readFileSync(path.join(root, 'src/schema.sql'), 'utf8')), show = p => path.relative(root, p.file) + ':' + p.line;
  for (const p of r.problems) console.log(`${show(p)} ${p.message}`);
  if (process.argv.includes('--list')) for (const u of r.unknown) console.log(`  not checked ${show(u)} ${u.why}`);
  let pgBad = null;
  if (option('--pg')) { // the same texts, translated by the production translator, prepared on a real PostgreSQL
    const { openPgDb, assertTestPgUrl } = await import(path.join(root, 'src/db-pg.js')), { queryToPg } = await import(path.join(root, 'src/sql-pg.js')), { default: pg } = await import('pg');
    const url = assertTestPgUrl(option('--pg')), schema = 'sql_check'; await (await openPgDb(url, { schema, legacyProjects: false })).close();
    const client = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` }); await client.connect(); pgBad = [];
    for (const [text, at] of r.good) { try { await client.query('PREPARE s AS ' + queryToPg(text).text.replace(/;\s*$/, '')); await client.query('DEALLOCATE s'); } catch (e) { pgBad.push(`${show(at)} ${e.message}`); } }
    await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end(); for (const line of pgBad) console.log('PostgreSQL ' + line);
  }
  console.log(JSON.stringify({ ...(pgBad && { preparedOnPostgres: r.good.size, postgresProblems: pgBad.length }), statements: r.statements, checked: r.statements - r.unknown.length, notChecked: r.unknown.length, rowTypes: r.checkedTypes, arguments: r.checkedArguments, problems: r.problems.length, seconds: ((performance.now() - begun) / 1000).toFixed(1) }));
  process.exitCode = r.problems.length || pgBad?.length ? 1 : 0;
}
