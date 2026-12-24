// Finds every SQL statement in src/ with the checker's own finder and records its text, its arguments as source code, and what PostgreSQL says about it.
//   AIGILE_TEST_PG_URL=… node codemod/extract.mjs   → .tmp/sites.json
import fs from 'node:fs'; import path from 'node:path'; import ts from 'typescript';
import { openPgDb, connectPg, numbered } from '../../../src/db-pg.js';

const ROOT = path.resolve(import.meta.dirname, '../../..'), src = path.join(ROOT, 'src');
// the finder of the checker, without its command line part
const code = fs.readFileSync(path.join(import.meta.dirname, '../checker.mjs'), 'utf8').replace(/if \(import\.meta\.main\)[\s\S]*$/, '').replace(/from "typescript"/, `from ${JSON.stringify(import.meta.resolve('typescript'))}`) + '\nexport { findSql, valuesOf, describe };';
const { findSql, valuesOf, describe } = await import('data:text/javascript,' + encodeURIComponent(code));

const url = process.env.AIGILE_TEST_PG_URL, schema = `evalpg_extract_${process.pid}`;
await (await openPgDb(url, { schema, legacyProjects: false })).close();
const client = await connectPg(url); await client.query(`SET search_path = ${schema}`);
const relations = new Map((await client.query('SELECT oid, relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace')).rows.map(r => [Number(r.oid), r.relname]));
const files = fs.readdirSync(src).filter(n => /\.(js|ts)$/.test(n) && !n.endsWith('.d.ts')).map(n => path.join(src, n));
const { config } = ts.readConfigFile(path.join(src, 'tsconfig.json'), ts.sys.readFile);
const program = ts.createProgram(files, ts.parseJsonConfigFileContent(config, ts.sys, src).options), checker = program.getTypeChecker();
const INFRA = /^(db-pg|migrations|server-lock)\.js$/; // the adapter and the runner are not application queries
const sites = [];
for (const file of files) {
  const name = path.basename(file); if (INFRA.test(name)) continue;
  const source = program.getSourceFile(file);
  for (const [node, texts] of findSql(source, checker)) {
    const values = valuesOf(node), call = ts.isCallExpression(node.parent) && node.parent.arguments[0] === node ? node.parent : null;
    const how = call ? /\.(get|all|run)$/.exec(call.expression.getText())?.[1] ?? 'other' : ts.isArrayLiteralExpression(node.parent) ? 'batch' : 'other';
    const site = { at: `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, how, source: (call ?? (how === 'batch' ? node.parent : node)).getText(), args: values?.map(v => v.getText()) ?? null, spread: values?.some(ts.isSpreadElement) ?? false, texts: null };
    if (texts) { site.texts = []; for (const text of new Set(texts)) { const d = await describe(numbered(text), client); site.texts.push({ sql: numbered(text), error: d.error, types: d.types, columns: d.columns?.map(c => ({ name: c.name, type: c.dataTypeID, table: relations.get(c.tableID) ?? null })) }); } }
    sites.push(site);
  }
}
await client.query(`DROP SCHEMA ${schema} CASCADE`); await client.end();
fs.mkdirSync(path.join(import.meta.dirname, '../.tmp'), { recursive: true });
fs.writeFileSync(path.join(import.meta.dirname, '../.tmp/sites.json'), JSON.stringify(sites, null, 1));
const one = sites.filter(s => s.texts?.length === 1 && !s.texts[0].error);
console.log({ sites: sites.length, oneText: one.length, severalTexts: sites.filter(s => s.texts?.length > 1).length, unknownText: sites.filter(s => !s.texts).length, fragments: sites.filter(s => s.texts?.some(t => t.error)).length, how: Object.groupBy(sites, s => s.how) && Object.fromEntries(Object.entries(Object.groupBy(sites, s => s.how)).map(([k, v]) => [k, v.length])) });
