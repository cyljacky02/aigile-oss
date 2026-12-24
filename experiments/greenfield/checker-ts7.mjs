// A3: A2, and the row type next to the SQL: does the statement return these columns, with these types? (Not whether they can be NULL.)
//   AIGILE_TEST_PG_URL=postgres://… node a3.mjs <checkout> [--list]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as ast from "typescript7/ast";
import { API, SymbolFlags, TypeFlags } from "typescript7/sync";

const ts = { ...ast, SymbolFlags, TypeFlags };
const isText = (node) =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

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
  if (isText(node) || ts.isNumericLiteral(node))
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
  const types = type.isUnionType() ? type.getTypes() : [type];
  return types.every((one) => one.isStringLiteralType())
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
  const from = symbol?.valueDeclaration?.resolve();
  const fixed =
    from &&
    (ts.isPropertyAssignment(from) ||
      (ts.isVariableDeclaration(from) &&
        ts.getCombinedNodeFlags(from) & ts.NodeFlags.Const));
  return fixed ? from.initializer : undefined;
}

/** The values written next to an SQL text: db.get(text, a, b) or [text, [a, b]] */
function valuesOf(node) {
  const { parent } = node;
  if (ts.isCallExpression(parent) && parent.arguments[0] === node)
    return /\b(db|raw)\s*\.(get|all|run)$/.test(parent.expression.getText())
      ? parent.arguments.slice(1)
      : null;
  if (ts.isArrayLiteralExpression(parent) && parent.elements[0] === node) {
    const [, values, more] = parent.elements;
    if (values && !more && ts.isArrayLiteralExpression(values))
      return [...values.elements];
  }
  return null;
}

/** [node, texts] for every SQL text; texts is null when it cannot be known */
function findSql(source, checker, extra) {
  const found = [];
  const visit = (node) => {
    if (
      isText(node) ||
      ts.isTemplateExpression(node) ||
      isPlus(node) ||
      valuesOf(node)
    ) {
      const texts = textsOf(node, checker, extra);
      let first = node;
      while (isPlus(first)) first = first.left;
      if (
        texts ? texts.some(isSql) : isSql(first.head?.text ?? first.text ?? "")
      )
        return void found.push([node, texts]);
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return found;
}

/** What a value can be, or null when TypeScript does not know */
function kindsOf(type) {
  const kinds = (type.isUnionType() ? type.getTypes() : [type]).map(({ flags }) => {
    if (flags & ts.TypeFlags.StringLike) return "text";
    if (flags & ts.TypeFlags.NumberLike) return "bigint";
    if (flags & ts.TypeFlags.BooleanLike) return "boolean";
    if (flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return "null";
    return flags & ts.TypeFlags.Object ? "object" : null;
  });
  return kinds.includes(null) ? null : kinds.filter((kind) => kind !== "null");
}
/** PostgreSQL's type numbers, as src/db-pg.js returns their values */
const KIND = {
  16: "bigint", // boolean
  17: "object", // bytea
  20: "bigint",
  23: "bigint", // integer
  25: "text",
  114: "text", // json, sent as JSON.stringify(…)
  1009: "object", // text[]
  1016: "object", // bigint[]
  1700: "bigint", // numeric
};

/** Compares the values with the parameter types that PostgreSQL reports */
function wrongValues(values, types, checker, typed) {
  const rest = values.findIndex(ts.isSpreadElement);
  if (rest < 0 && values.length !== types.length)
    return [`${types.length} parameters, ${values.length} values`];
  return (rest < 0 ? values : values.slice(0, rest)).flatMap((value, i) => {
    const wrong = (kindsOf(checker.getTypeAtLocation(value)) ?? []).filter(
      (kind) =>
        KIND[types[i]] &&
        kind !== KIND[types[i]] &&
        (typed || kind !== "object"),
    );
    return wrong.length
      ? [
          `$${i + 1} is ${KIND[types[i]]}, the value can be ${wrong.join(" or ")}`,
        ]
      : [];
  });
}

/** Compares the row type in db.get<Row>(…) with the columns that the statement returns */
function wrongRow(row, columns, checker) {
  const properties = checker.getPropertiesOfType(
    checker.getTypeFromTypeNode(row),
  );
  return properties.flatMap((property) => {
    const column = columns.find(({ name }) => name === property.name);
    if (!column) return [`the statement does not return "${property.name}"`];
    const kind = KIND[column.dataTypeID];
    const wrong = (kindsOf(checker.getTypeOfSymbol(property)) ?? []).filter(
      (one) => kind && one !== kind,
    );
    return wrong.length
      ? [
          `"${property.name}" is ${kind}, the row type says ${wrong.join(" or ")}`,
        ]
      : [];
  });
}

export async function check(program, files, { numbered, client, extra }) {
  const problems = [];
  const skipped = [];
  let count = 0;
  for (const file of files) {
    const source = program.getSourceFile(file);
    const { checker } = program.getProject();
    for (const [node, texts] of findSql(source, checker, extra)) {
      count++;
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      const at = `${file}:${line + 1}`;
      if (!texts) skipped.push(at);
      for (const text of texts ?? []) {
        const sql = CONDITION.test(text) ? `SELECT 1 WHERE ${text}` : text;
        const { types, columns, error } = await describe(numbered(sql), client);
        if (!error) {
          const values = extra?.values(node, checker) ?? valuesOf(node);
          const row = values && node.parent.typeArguments?.[0];
          for (const message of [
            ...(values
              ? wrongValues(values, types, checker, file.endsWith(".ts"))
              : []),
            ...(row ? wrongRow(row, columns, checker) : []),
          ])
            problems.push(`${at} ${message}`);
          continue;
        }
        const fragment = CONDITION.test(text) || /at end of input/.test(error);
        if (fragment && /at end of input|missing FROM-clause/.test(error))
          skipped.push(at);
        else problems.push(`${at} ${error}`);
      }
    }
  }
  return { count, problems, skipped };
}

/** Lets PostgreSQL prepare and describe a statement without running it (the Submittable interface of pg) */
const describe = (text, client) =>
  new Promise((resolve) => {
    const result = { types: [], columns: [] };
    const onTypes = (message) => (result.types = message.dataTypeIDs);
    client.query({
      submit(connection) {
        this.connection = connection;
        connection.once("parameterDescription", onTypes);
        connection.parse({ text });
        connection.describe({ type: "S" });
        connection.sync();
      },
      handleRowDescription: (message) => (result.columns = message.fields),
      handleError(error) {
        this.connection.off("parameterDescription", onTypes);
        resolve({ error: error.message });
      },
      handleReadyForQuery: () => resolve(result),
    });
  });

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
  const api = new API();
  // the options of src/tsconfig.json
  const program = api.createProgram(files, {
    target: 9, lib: ["lib.es2022.d.ts", "lib.webworker.d.ts"], types: [], module: 99, moduleResolution: 100,
    strict: true, noEmit: true, allowImportingTsExtensions: true, allowJs: true, skipLibCheck: true,
  });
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
  api.close();
  process.exitCode = problems.length ? 1 : 0;
}
