import { AsyncLocalStorage } from 'node:async_hooks';
import { openOrm } from './db/client.ts';
import { guardedWrites } from './guarded-writes.js';
import { CLAIM_ACTIVATION_KEY, workspaceActivationMatches } from './workspace-activation.ts';

const fence = `INSERT INTO app_settings (key, value) SELECT 'workspace_write_guard', NULL
  WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)`;

/** current()：這個伺服器目前的啟用記錄 */
export function bindWorkspaceWrites(db, current) {
  const writeScope = new AsyncLocalStorage(), orm = openOrm(db);
  async function batch(statements, options) {
    if (!writeScope.getStore()) return db.batch(statements, options);
    const record = current();
    try {
      const [, ...results] = await db.batch([[fence, [CLAIM_ACTIVATION_KEY, record]], ...statements], options);
      return results;
    } catch (error) {
      if (!await workspaceActivationMatches(orm, record)) {
        throw Object.assign(new Error('次工作區寫入需重新啟用'), { code: 'CLAIMS_REACTIVATION_REQUIRED' });
      }
      throw error;
    }
  }
  return {
    db: { ...db, ...guardedWrites(db, batch) },
    withinWrite: callback => writeScope.run(true, callback),
  };
}
