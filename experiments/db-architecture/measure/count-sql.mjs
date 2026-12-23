// Counts string and template literals in src/ that are SQL statements, from the syntax tree, so subqueries and comments do not count.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';
import { ROOT, SCHEMA } from '../lib/lab.mjs';
const SQL = /^\s*(SELECT\b|INSERT\s+(OR\s+\w+\s+)?INTO\b|UPDATE\s+(\$\{\}|\w+)[\s\S]*\bSET\b|DELETE\s+FROM\b|WITH\s+(RECURSIVE\s+)?\w+|PRAGMA\b)/;
let statements = 0, dynamic = 0, returning = 0; const files = {};
for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter(f => /\.(js|ts)$/.test(f) && !f.endsWith('.d.ts'))) {
  const sf = ts.createSourceFile(f, fs.readFileSync(path.join(ROOT, 'src', f), 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = node => {
    let text = null, parts = 0;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node)) { text = node.head.text + node.templateSpans.map(s => '${}' + s.literal.text).join(''); parts = node.templateSpans.length; }
    if (text && SQL.test(text)) { statements++; files[f] = (files[f] || 0) + 1; if (parts) dynamic++; if (/\bRETURNING\b/.test(text)) returning++; }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
const db = new DatabaseSync(':memory:'); db.exec(SCHEMA);
const n = type => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'").get(type).n;
const out = { statements, inFiles: Object.keys(files).length, builtFromParts: dynamic, returning, schema: { tables: n('table'), indexes: n('index'), triggers: n('trigger'), views: n('view') } };
fs.writeFileSync(path.join(ROOT, 'experiments/db-architecture/results/sql-count.json'), JSON.stringify(out, null, 1) + '\n'); console.log(JSON.stringify(out));
