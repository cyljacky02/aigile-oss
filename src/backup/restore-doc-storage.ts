// 匯入備份的專案文件先存在別的位置，對照存在 app_settings；讀取和刪除時換成那個位置
import type { TextDatabase } from "../guarded-writes.ts";

export const RESTORED_DOC_PREFIX = "restore_doc_object:";

interface Storage {
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<unknown>;
}

export function resolveDocStorage<Base extends Storage>(
  db: Pick<TextDatabase, "get">,
  storage: Base | null,
) {
  if (!storage) return null;
  async function resolve(key: string) {
    if (!key.startsWith("docs/")) return key;
    const record = await db.get<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = ?",
      RESTORED_DOC_PREFIX + key.slice(5),
    );
    return record?.value || key;
  }
  return {
    ...storage,
    async get(key: string) {
      return storage.get(await resolve(key));
    },
    async delete(key: string) {
      return storage.delete(await resolve(key));
    },
  };
}
