// Lines without blanks and comments, tokens, manual row types and unchecked parts of the two versions
import fs from 'node:fs'; import ts from 'typescript';
const out = {}; const code = s => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => l.trim() && !/^\s*\/\//.test(l)).length;
for (const f of ['kb-pages', 'release-batches', 'project-board', 'db']) for (const a of ['native', 'drizzle']) {
  const s = fs.readFileSync(new URL(`./${a}/${f}.ts`, import.meta.url), 'utf8'); const sf = ts.createSourceFile('x.ts', s, 99, true); let functions = 0; if (f !== 'db') { const v = n => { if (ts.isObjectLiteralExpression(n) && ts.isParenthesizedExpression(n.parent) && ts.isArrowFunction(n.parent.parent) && ts.isVariableDeclaration(n.parent.parent.parent)) functions += n.properties.length; ts.forEachChild(n, v); }; v(sf); }
  const imports = sf.statements.filter(ts.isImportDeclaration).reduce((n, x) => n + x.getText().split('\n').length, 0);
  (out[f] ??= {})[a] = { lines: code(s), ofWhichImports: imports, tokens: (s.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '').match(/[A-Za-z_$][\w$]*|\d+|[^\s\w]/g) ?? []).length, functions, manualRowTypes: (s.match(/db\.(get|all)<|\.get<\{/g) ?? []).length, sqlFragments: a === 'drizzle' ? (s.match(/\bsql(<\w+>)?`/g) ?? []).length : undefined };
}
const sum = a => ['kb-pages', 'release-batches', 'project-board'].reduce((n, f) => { for (const k of ['lines', 'ofWhichImports', 'tokens', 'functions', 'manualRowTypes', 'sqlFragments']) n[k] = (n[k] ?? 0) + (out[f][a][k] ?? 0); return n; }, {});
out.total = { native: sum('native'), drizzle: sum('drizzle') }; fs.writeFileSync(new URL('../results/poc-size.json', import.meta.url), JSON.stringify(out, null, 1)); console.log(JSON.stringify(out.total), JSON.stringify(out.db));
