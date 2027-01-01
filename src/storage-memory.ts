// 專案文件區放在記憶體裡（測試用）；介面同 node/storage-dir.ts
import { safeKey } from "./storage-key.ts";

export function memStorage() {
  const map = new Map<string, Uint8Array>();
  return {
    map,
    async put(key: string, bytes: Uint8Array) {
      map.set(safeKey(key), new Uint8Array(bytes));
    },
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async delete(key: string) {
      map.delete(key);
    },
    async read(key: string) {
      return map.get(key) ?? null;
    },
    async create(key: string, bytes: Uint8Array) {
      if (map.has(safeKey(key))) return false;
      map.set(key, new Uint8Array(bytes));
      return true;
    },
  };
}
