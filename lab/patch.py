import re
p='src/db-pg.js'; s=open(p).read()
s=s.replace("export function pgAdapter(pool) {\n","import { AsyncLocalStorage as ALS } from 'node:async_hooks';\nexport const txStore = new ALS();\nexport const stats = { q: 0, retry: 0, commit: 0, giveup: 0 };\nexport function pgAdapter(pool) {\n  return txAware(pool, plainAdapter(pool));\n}\n"+'''
// LAB: every call inside a request joins that request's transaction
function txAware(pool, plain) {
  const inTx = () => { const t = txStore.getStore(); return t && t.pool === pool && t.open ? t : null; };
  const lock = (t, fn) => { const r = t.chain.then(fn); t.chain = r.catch(() => {}); return r; };
  const note = (t, e) => { if (['40001', '40P01'].includes(e.code)) t.conflict = e; if (e.code === '25P02') t.poisoned = e; throw e; };
  const one = (t, sql, args) => t.client.query(toQuery(sql, args)).catch(e => note(t, e));
  const isRead = sql => /^\\s*(SELECT|WITH)\\b/i.test(sql) && !/\\b(INSERT|UPDATE|DELETE)\\b/i.test(sql);
  const guarded = (t, sql, args) => lock(t, async () => {
    if (isRead(sql)) return one(t, sql, args);
    await t.client.query('SAVEPOINT s');
    try { const r = await one(t, sql, args); await t.client.query('RELEASE s'); return r; }
    catch (e) { await t.client.query('ROLLBACK TO s').catch(() => {}); throw e; }
  });
  return { ...plain, pool,
    async get(sql, ...a) { const t = inTx(); return t ? clean((await guarded(t, sql, a)).rows)[0] ?? null : plain.get(sql, ...a); },
    async all(sql, ...a) { const t = inTx(); return t ? clean((await guarded(t, sql, a)).rows) : plain.all(sql, ...a); },
    async run(sql, ...a) { const t = inTx(); return t ? { changes: (await guarded(t, sql, a)).rowCount ?? 0 } : plain.run(sql, ...a); },
    async batch(stmts, o = {}) {
      const t = inTx(); if (!t) return plain.batch(stmts, o);
      return lock(t, async () => {
        await t.client.query('SAVEPOINT b');
        try {
          if (o.restoreLock) await t.client.query(`SELECT pg_advisory_xact_lock${o.restoreLock === 'shared' ? '_shared' : ''}(764138, hashtext(current_schema()))`);
          const out = []; for (const [sql, args] of stmts) { const r = await one(t, sql, args); out.push(o.rows ? clean(r.rows) : r.rowCount); }
          await t.client.query('RELEASE b'); return out;
        } catch (e) { await t.client.query('ROLLBACK TO b').catch(() => {}); throw e; }
      });
    } };
}
function plainAdapter(pool) {
''',1)
open(p,'w').write(s)
p='src/core.js'; s=open(p).read()
s=s.replace("turns = createWriteTurns();","turns = createWriteTurns({ db });\n  if (live) { const push = live.toPeople; live = { ...live, toPeople: (...a) => turns.after(() => push(...a)) }; }",1)
s=s.replace("      return await api.fetch(req, { url, base, timing });","      return await turns.retrying(() => api.fetch(turns.transactional ? req.clone() : req, { url, base, timing }));",1)
s=s.replace("return turns.run(routeKey, work);\n","return turns.run(routeKey, work);\n",1)
open(p,'w').write(s)
