// 次工作區的寫入保護：這個伺服器的啟用記錄還在，寫入才算數
import { AsyncLocalStorage } from "node:async_hooks";
import type { Statement } from "../api.ts";
import { openOrm } from "../db/client.ts";
import {
  guardedWrites,
  type BatchOptions,
  type Database,
} from "../guarded-writes.ts";
import {
  CLAIM_ACTIVATION_KEY,
  workspaceActivationMatches,
} from "../projects/workspace-activation.ts";

// 啟用記錄對不上時，會存一個 NULL 進不准 NULL 的欄位，整批就跟著失敗
const fence = `INSERT INTO app_settings (key, value) SELECT 'workspace_write_guard', NULL
  WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ? AND value = ?)`;

/** current()：這個伺服器目前的啟用記錄 */
export function bindWorkspaceWrites<Base extends Database>(
  db: Base,
  current: () => string | null,
) {
  const writeScope = new AsyncLocalStorage<true>();
  const orm = openOrm(db);
  async function batch<Result = number>(
    statements: Statement[],
    options?: BatchOptions,
  ): Promise<Result[]> {
    if (!writeScope.getStore()) return db.batch<Result>(statements, options);
    const record = current();
    try {
      const [, ...results] = await db.batch<Result>(
        [[fence, [CLAIM_ACTIVATION_KEY, record]], ...statements],
        options,
      );
      return results;
    } catch (error) {
      if (!(await workspaceActivationMatches(orm, record))) {
        throw Object.assign(new Error("次工作區寫入需重新啟用"), {
          code: "CLAIMS_REACTIVATION_REQUIRED",
        });
      }
      throw error;
    }
  }
  return {
    db: { ...db, ...guardedWrites(db, batch) },
    withinWrite: <Result>(callback: () => Result) =>
      writeScope.run(true, callback),
  };
}
