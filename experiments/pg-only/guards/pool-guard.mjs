// Design 2: the guard sits in the connection pool, so the raw adapter, Drizzle and drizzle.transaction() all pass it. Replaces restore-write-guard.js and guarded-writes.js.
import { AsyncLocalStorage } from 'node:async_hooks'; import pg from 'pg'; import { isRead } from './proxy-orm.mjs';
const textOf = q => (typeof q === 'string' ? q : q.text);
export class GuardedPool extends pg.Pool {
  #scope = new AsyncLocalStorage();
  /** first: statements that run at the start of every writing transaction. explain(error, client): the error the caller should see; it uses the same
   *  connection, because asking the pool for a second one while holding the first blocks for ever when all requests do it */
  run(guard, work) { return this.#scope.run(guard, work); }
  query(config, values, callback) {
    const guard = this.#scope.getStore();
    if (!guard || isRead(textOf(config)) || typeof values === 'function' || callback) return super.query(config, values, callback);
    return this.#write(guard, client => client.query(config, values));
  }
  async #write(guard, work) {
    const client = await super.connect();
    try { await client.query('BEGIN'); for (const [text, args] of guard.first) await client.query(text, args); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK').catch(() => {}); throw await guard.explain(error, client); } finally { client.release(); }
  }
  connect(callback) { // pool.query() itself comes in here with a callback
    const guard = this.#scope.getStore(); if (callback || !guard) return super.connect(callback);
    return super.connect().then(client => new Proxy(client, { get: (target, key) => {
      if (key !== 'query') { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
      return async (config, values) => { const text = textOf(config);
        try { if (/^\s*begin\b/i.test(text)) { const r = await target.query(config, values); for (const [t, a] of guard.first) await target.query(t, a); target.guarded = true; return r; }
          if (!target.guarded && !isRead(text)) throw new Error('A write on a pooled connection needs a transaction');
          if (/^\s*(commit|rollback)\s*;?\s*$/i.test(text)) target.guarded = false; return await target.query(config, values);
        } catch (error) { await target.query('ROLLBACK').catch(() => {}); target.guarded = false; throw await guard.explain(error, target); } }; } }));
  }
}
/** The restore lock as a pool guard, same statements and codes as src/restore-write-guard.js */
export function restoreGuard(generation, record = null) {
  const value = async (client, key) => (await client.query('SELECT value FROM app_settings WHERE key = $1', [key])).rows[0]?.value;
  return { first: [['SELECT pg_advisory_xact_lock_shared(764138, hashtext(current_schema()))', []],
    record ? ["INSERT INTO app_settings (key, value) SELECT 'restore_session_guard', NULL WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state' AND value = $1)", [record]]
      : ["INSERT INTO app_settings (key, value) SELECT 'restore_transaction_guard', NULL WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state') OR COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '') <> $1", [generation]]],
  async explain(error, client) {
    if (error.code === 'RESTORE_IN_PROGRESS' || error.code === 'RESTORE_CHANGED') return error;
    if ((await value(client, 'restore_state') ?? null) !== record) return Object.assign(new Error('restore in progress'), { code: 'RESTORE_IN_PROGRESS' });
    if ((await value(client, 'restore_generation') ?? '') !== generation) return Object.assign(new Error('restored'), { code: 'RESTORE_CHANGED' }); return error;
  } };
}
