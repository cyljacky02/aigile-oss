// A1: finds every SQL text in src/ that is known without running the program, and lets PostgreSQL prepare it on an empty schema.
//   AIGILE_TEST_PG_URL=postgres://… node a1.mjs <checkout> [--list]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const STATEMENT = /^\s*(--[^\n]*\n\s*)*(SELECT|INSERT|UPDATE|DELETE|WITH)\s/;
const CONDITION = /^\s*\(?\s*(NOT )?EXISTS\s*\(/;
const isSql = (text) => STATEMENT.test(text) || CONDITION.test(text);

/** Every text an expression can have, or null when a part is only known at run time */
function textsOf(node, checker, extra) {
  const go = (part) => textsOf(part, checker, extra);
  const join = (parts) =>
    parts.reduce(
      (done, next) =>
        done && next && done.length * next.length <= 32
          ? done.flatMap((start) => next.map((end) => start + end))
          : null,
      [""],
    );
  const special = extra?.texts(node, go, checker);
  if (special) return special;
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
    return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return go(node.expression);
  if (ts.isTemplateExpression(node))
    return join([
      [node.head.text],
      ...node.templateSpans.flatMap((span) => [
        go(span.expression),
        [span.literal.text],
      ]),
    ]);
  if (isPlus(node)) return join([go(node.left), go(node.right)]);
  if (ts.isConditionalExpression(node)) {
    const both = [go(node.whenTrue), go(node.whenFalse)];
    return both.includes(null) ? null : both.flat();
  }
  const value = constant(node, checker);
  if (value) return go(value);
  const type = checker.getTypeAtLocation(node); // a parameter typed "id" | "clear_id"
  const types = type.isUnion() ? type.types : [type];
  return types.every((one) => one.isStringLiteral())
    ? types.map((one) => one.value)
    : null;
}
const isPlus = (node) =>
  ts.isBinaryExpression(node) &&
  node.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** What a const, or a property of a constant object, was set to; also when it is imported */
function constant(node, checker) {
  if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol && symbol.flags & ts.SymbolFlags.Alias)
    symbol = checker.getAliasedSymbol(symbol);
  const from = symbol?.valueDeclaration;
  const fixed =
    from &&
    (ts.isPropertyAssignment(from) ||
      (ts.isVariableDeclaration(from) &&
        ts.getCombinedNodeFlags(from) & ts.NodeFlags.Const));
  return fixed ? from.initializer : undefined;
}

/** [node, texts] for every SQL text; texts is null when it cannot be known */
function findSql(source, checker, extra) {
  const found = [];
  const visit = (node) => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateExpression(node) ||
      isPlus(node)
    ) {
      const texts = textsOf(node, checker, extra);
      let first = node;
      while (isPlus(first)) first = first.left;
      if (texts ? texts.some(isSql) : isSql(first.head?.text ?? first.text))
        return void found.push([node, texts]);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return found;
}

export async function check(program, files, { numbered, client, extra }) {
  const problems = [];
  const skipped = [];
  let count = 0;
  for (const file of files) {
    const source = program.getSourceFile(file);
    const checker = program.getTypeChecker();
    for (const [node, texts] of findSql(source, checker, extra)) {
      count++;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      const at = `${file}:${line + 1}`;
      if (!texts) skipped.push(at);
      for (const text of texts ?? []) {
        const sql = CONDITION.test(text) ? `SELECT 1 WHERE ${text}` : text;
        const error = await prepare(numbered(sql), client);
        if (!error) continue;
        const fragment = CONDITION.test(text) || /at end of input/.test(error);
        if (fragment && /at end of input|missing FROM-clause/.test(error))
          skipped.push(at);
        else problems.push(`${at} ${error}`);
      }
    }
  }
  return { count, problems, skipped };
}

async function prepare(sql, client) {
  try {
    await client.query(`PREPARE checked AS ${sql}`);
    await client.query("DEALLOCATE checked");
  } catch (error) {
    return error.message;
  }
}

if (import.meta.main) {
  const src = path.resolve(process.argv[2] ?? ".", "src");
  const { openPgDb, connectPg, assertTestPgUrl, numbered } = await import(
    pathToFileURL(path.join(src, "db-pg.js"))
  );
  const url = assertTestPgUrl(process.env.AIGILE_TEST_PG_URL ?? "");
  const schema = `evalpg_check_${process.pid}`;
  await (await openPgDb(url, { schema, legacyProjects: false })).close();
  const client = await connectPg(url);
  await client.query(`SET search_path = ${schema}`);
  const files = fs
    .readdirSync(src)
    .filter((name) => /\.(js|ts)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => path.join(src, name));
  const { config } = ts.readConfigFile(
    path.join(src, "tsconfig.json"),
    ts.sys.readFile,
  );
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, src);
  const program = ts.createProgram(files, options);
  const { count, problems, skipped } = await check(program, files, {
    numbered,
    client,
  });
  await client.query(`DROP SCHEMA ${schema} CASCADE`);
  await client.end();
  for (const problem of problems) console.log(problem);
  if (process.argv.includes("--list"))
    for (const at of skipped) console.log(`not checked: ${at}`);
  console.log(
    `${count} SQL texts, ${new Set(skipped).size} not checked, ${problems.length} problems`,
  );
  process.exitCode = problems.length ? 1 : 0;
}
