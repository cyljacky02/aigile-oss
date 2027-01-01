// 訊息附件和技能包存在資料庫，切成 512 KB 一塊存放。
import type { Statement } from "./api.ts";
import type { Database } from "./guarded-writes.ts";

const CHUNK = 512 * 1024;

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
      const statements: Statement[] = [
        ["DELETE FROM file_chunks WHERE file_id = ?", [key]],
      ];
      for (let i = 0, n = 0; i < bytes.length; i += CHUNK, n++) {
        statements.push([
          "INSERT INTO file_chunks (file_id, idx, data) VALUES (?,?,?)",
          [key, n, bytes.subarray(i, i + CHUNK)],
        ]);
      }
      await db.batch(statements);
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
