// node --import: the real application with three modules on the new data layer. src/ is not changed on disk.
import fs from 'node:fs'; import { registerHooks } from 'node:module'; import { fileURLToPath } from 'node:url';
const SRC = new URL('../../../../src/', import.meta.url).href, HERE = new URL('./', import.meta.url).href;
const swap = (s, a, b) => { if (s.split(a).length !== 2) throw new Error('expected one match: ' + a); return s.replace(a, () => b); };
const edits = process.env.POC && {
  // interactive transactions through the guarded batch(): a statement may be a function
  'db-pg.js': s => swap(swap(swap(s, 'for (const [sql] of stmts) check(sql);', "for (const s of stmts) if (typeof s !== 'function') check(s[0]);"), 'for (const [sql, args] of stmts) {', "for (const s of stmts) { if (typeof s === 'function') { results.push(await s(c)); continue; } const [sql, args] = s;"), '  return {\n    async get(sql', '  return {\n    pool,\n    async get(sql'),
};
registerHooks({
  resolve: (specifier, context, next) => (process.env.POC && /^\.\/(kb-pages|release-batches|project-board)\.js$/.test(specifier) && context.parentURL === SRC + 'core.js' ? { url: new URL(specifier, HERE).href, shortCircuit: true } : next(specifier, context)),
  load(url, context, next) {
    // this test looks at the SQL text of a batch to know when the competing write arrives; a transaction is a function here
    if (process.env.POC && url.endsWith('/scripts/project-governance-test.js')) return { format: 'module', source: fs.readFileSync(fileURLToPath(url), 'utf8').replaceAll('statements.some(([sql]) => ', "statements.some(s => typeof s === 'function') || statements.some(([sql]) => "), shortCircuit: true };
    const e = edits && url.startsWith(SRC) && edits[url.slice(SRC.length)]; return e ? { format: 'module', source: e(fs.readFileSync(fileURLToPath(url), 'utf8')), shortCircuit: true } : next(url, context); },
});
