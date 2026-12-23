// node --import …/register.mjs with EVAL_OPTION=A|B: the real application gets the ported modules. src/ is not modified.
// Also names the test schemas evalpg_*, and gives the adapter the array rows that Drizzle's proxy driver needs.
import fs from 'node:fs'; import { registerHooks } from 'node:module'; import { fileURLToPath } from 'node:url';
const SRC = new URL('../../../../src/', import.meta.url).href, option = process.env.EVAL_OPTION, bridge = new URL('./bridge.mjs', import.meta.url).href;
const swap = (s, from, to) => { if (s.split(from).length !== 2) throw new Error('product swap: expected one match for ' + from); return s.replace(from, () => to); };
const cut = (s, from, to, text) => { const a = s.indexOf(from), b = s.indexOf(to, a); if (a < 0 || b < 0) throw new Error('product swap: ' + from); return s.slice(0, a) + text + s.slice(b); };
const edits = {
  'db-pg.js': s => swap(s, "runId ? `t_${testHash(runId)}_` : 't_'", "runId ? `evalpg_${testHash(runId)}_` : 'evalpg_t_'"),
  'db-pg-core.js': s => swap(swap(s, 'const result = await q(c, sql, args);\n          results.push(rows ? clean(result.rows) : result.rowCount);', "const result = await (rows === 'array' ? c.query({ ...toQuery(sql, args), rowMode: 'array' }) : q(c, sql, args));\n          results.push(rows === 'array' ? result.rows : rows ? clean(result.rows) : result.rowCount);"),
    'async run(sql, ...args)', "async arrays(sql, args) { return (await pool.query({ ...toQuery(sql, args), rowMode: 'array' })).rows; },\n    async run(sql, ...args)"),
  ...(option && { 'login.js': s => {
    s = `import { loginFor } from ${JSON.stringify(bridge)};\n` + swap(s, "const clearFails = u => db.run('DELETE FROM login_fails WHERE username = ?', u);", 'const attempts = loginFor(db, LOCK_MS, PAIR_TTL_MS); const clearFails = u => attempts.clear(u);');
    s = cut(s, 'const r = await db.get(`INSERT INTO login_fails', '    if (Math.random()', 'const r = await attempts.reserve(u, now);\n');
    s = cut(s, 'const r = await db.get(`INSERT INTO login_fails', '    return r.count;\n  }\n  // 猜滿了', 'const r = { count: await attempts.reservePair(now) };\n');
    s = cut(s, 'return db.batch([\n      [\'UPDATE pair_codes', '  }\n  // 配對成功', 'return attempts.voidPairCodes(now);\n');
    return cut(s, "const releasePairAttempt = () => db.run(", '  let dummyHash', 'const releasePairAttempt = () => attempts.releasePair();\n');
  } }),
};
registerHooks({
  resolve: (specifier, context, next) => (option && /^\.\/(audit-log|project-templates|recovery)\.ts$/.test(specifier) && context.parentURL === SRC + 'core.js' ? { url: bridge, shortCircuit: true } : next(specifier, context)),
  load(url, context, next) { const edit = url.startsWith(SRC) && edits[url.slice(SRC.length)]; return edit ? { format: 'module', source: edit(fs.readFileSync(fileURLToPath(url), 'utf8')), shortCircuit: true } : next(url, context); },
});
if (process.env.EVAL_USED_FILE) process.on('exit', () => { const n = globalThis[Symbol.for('evalpg.calls')]; if (n) fs.appendFileSync(process.env.EVAL_USED_FILE, n + '\n'); });
