import { AsyncLocalStorage } from 'node:async_hooks';
import { guardedWrites } from './guarded-writes.js';

export const RESCUE_SCOPE_SQL = `COALESCE(
  (SELECT 'restore:' || value FROM app_settings WHERE key = 'restore_state'),
  'generation:' || COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '')
)`;
const generation = async db => (await db.get("SELECT value FROM app_settings WHERE key = 'restore_generation'"))?.value ?? '';
const restoreRecord = async db => (await db.get("SELECT value FROM app_settings WHERE key = 'restore_state'"))?.value ?? null;
const restoreGuard = `INSERT INTO app_settings (key, value) SELECT 'restore_transaction_guard', NULL
  WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    OR COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '') <> ?`;
const sessionGuard = `INSERT INTO app_settings (key, value) SELECT 'restore_session_guard', NULL
  WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state' AND value = ?)`;

export function bindRestoreWrites(db) {
  const writes = new AsyncLocalStorage();
  async function batch(statements, options) {
    const scope = writes.getStore();
    if (!scope) return db.batch(statements, options);
    try {
      const assertion = scope.record ? [sessionGuard, [scope.record]] : [restoreGuard, [scope.generation]];
      const [, ...results] = await db.batch([assertion, ...statements], { ...options, restoreLock: 'shared' });
      return results;
    } catch (error) {
      if (await restoreRecord(db) !== scope.record) {
        throw Object.assign(new Error('資料還原中，請稍後再試'), { code: 'RESTORE_IN_PROGRESS' });
      }
      if (await generation(db) !== scope.generation) {
        throw Object.assign(new Error('資料已還原，請重新載入後再試'), { code: 'RESTORE_CHANGED' });
      }
      throw error;
    }
  }
  const guarded = guardedWrites(db, batch);
  return {
    db: new Proxy(db, { get(target, key, receiver) {
      if (key === 'batch' || (writes.getStore() && Object.hasOwn(guarded, key))) return guarded[key];
      return Reflect.get(target, key, receiver);
    } }),
    snapshot: () => generation(db),
    run: (generation, callback, record = null) => writes.run({ generation, record }, callback),
    unscoped: callback => writes.run(null, callback),
  };
}
