// 訊息附件、技能包和專案文件存在資料庫，切成 512 KB 一塊存放。
import type { Statement } from "./api.ts";
import type { Database } from "./guarded-writes.ts";

const CHUNK = 512 * 1024;
/** 空的檔案也有一塊，才分得出「空的」和「沒有」 */
export const chunksOf = (bytes: Uint8Array) =>
  Array.from({ length: Math.max(1, Math.ceil(bytes.length / CHUNK)) }, (_, i) =>
    bytes.subarray(i * CHUNK, (i + 1) * CHUNK),
  );

interface DbStorage {
  /** 同一種存放處，改用另一個（加了保護的）資料庫介面 */
  forDatabase(db: Database): DbStorage;
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export function dbStorage(db: Database): DbStorage {
  return {
    forDatabase: dbStorage,
    async put(key, bytes) {
      await db.batch([
        ["DELETE FROM file_chunks WHERE file_id = ?", [key]],
        ...chunksOf(bytes).map((data, idx): Statement => [
          "INSERT INTO file_chunks (file_id, idx, data) VALUES (?,?,?)",
          [key, idx, data],
        ]),
      ]);
    },
    async get(key) {
      const rows = await db.all<{ data: Uint8Array }>(
        "SELECT data FROM file_chunks WHERE file_id = ? ORDER BY idx",
        key,
      );
      if (!rows.length) return null;
      const parts = rows.map(({ data }) => data);
      const whole = new Uint8Array(
        parts.reduce((total, part) => total + part.length, 0),
      );
      let offset = 0;
      for (const part of parts) {
        whole.set(part, offset);
        offset += part.length;
      }
      return whole;
    },
    async delete(key) {
      await db.run("DELETE FROM file_chunks WHERE file_id = ?", key);
    },
  };
}
