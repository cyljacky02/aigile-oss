// 還原鎖：匯入備份的時候，其他請求不能寫入；請求做到一半資料被還原了，它的寫入也要失敗
import { AsyncLocalStorage } from "node:async_hooks";
import type { Statement } from "./api.ts";
import {
  guardedWrites,
  type BatchOptions,
  type Database,
} from "./guarded-writes.ts";

export const RESCUE_SCOPE_SQL = `COALESCE(
  (SELECT 'restore:' || value FROM app_settings WHERE key = 'restore_state'),
  'generation:' || COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '')
)`;
/** 正在進行的還原；沒有在還原就沒有這一筆 */
export const RESTORE_ROUND = "restore_state";
/** 最後一次還原是哪一次 */
export const RESTORE_GENERATION = "restore_generation";
type Saved = { value: string };
const generation = async (db: Database) =>
  (
    await db.get<Saved>(
      "SELECT value FROM app_settings WHERE key = 'restore_generation'",
    )
  )?.value ?? "";
const restoreRecord = async (db: Database) =>
  (
    await db.get<Saved>(
      "SELECT value FROM app_settings WHERE key = 'restore_state'",
    )
  )?.value ?? null;
// 不該寫的時候，這兩句會存一個 NULL 進不准 NULL 的欄位，整批就跟著失敗：檢查和寫入在同一個交易裡，中間插不進還原
const restoreGuard = `INSERT INTO app_settings (key, value) SELECT 'restore_transaction_guard', NULL
  WHERE EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    OR COALESCE((SELECT value FROM app_settings WHERE key = 'restore_generation'), '') <> ?`;
const sessionGuard = `INSERT INTO app_settings (key, value) SELECT 'restore_session_guard', NULL
  WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state' AND value = ?)`;

interface Scope {
  /** 請求開始時的還原回合 */
  generation: string;
  /** 正在匯入的人自己的請求才有：那一次還原的紀錄 */
  record: string | null;
}

export function bindRestoreWrites<Base extends Database>(db: Base) {
  const writes = new AsyncLocalStorage<Scope | null>();
  async function batch<Result = number>(
    statements: Statement[],
    options?: BatchOptions,
  ): Promise<Result[]> {
    const scope = writes.getStore();
    if (!scope) return db.batch<Result>(statements, options);
    try {
      const assertion: Statement = scope.record
        ? [sessionGuard, [scope.record]]
        : [restoreGuard, [scope.generation]];
      const [, ...results] = await db.batch<Result>(
        [assertion, ...statements],
        { ...options, restoreLock: "shared" },
      );
      return results;
    } catch (error) {
      // 失敗的原因要重新查：是還原擋下的，還是寫入本身有錯
      if ((await restoreRecord(db)) !== scope.record) {
        throw Object.assign(new Error("資料還原中，請稍後再試"), {
          code: "RESTORE_IN_PROGRESS",
        });
      }
      if ((await generation(db)) !== scope.generation) {
        throw Object.assign(new Error("資料已還原，請重新載入後再試"), {
          code: "RESTORE_CHANGED",
        });
      }
      throw error;
    }
  }
  const guarded = guardedWrites(db, batch);
  return {
    // 每次用到才看有沒有在範圍裡：同一個 db 給所有請求用
    db: new Proxy(db, {
      get(target, key, receiver) {
        if (
          key === "batch" ||
          (writes.getStore() && Object.hasOwn(guarded, key))
        )
          return Reflect.get(guarded, key);
        return Reflect.get(target, key, receiver);
      },
    }),
    snapshot: () => generation(db),
    run: <Result>(
      generation: string,
      callback: () => Result,
      record: string | null = null,
    ) => writes.run({ generation, record }, callback),
    unscoped: <Result>(callback: () => Result) => writes.run(null, callback),
  };
}
