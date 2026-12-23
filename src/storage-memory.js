// 專案文件區放在記憶體裡（測試用）；介面同 storage-dir.js
import { safeKey } from './storage-dir.js';

export function memStorage() {
  const m = new Map();
  return {
    map: m,
    async put(key, bytes) { m.set(safeKey(key), new Uint8Array(bytes)); },
    async get(key) { return m.get(key) ?? null; },
    async delete(key) { m.delete(key); },
    async read(key) { return m.get(key) ?? null; },
    async create(key, bytes) { if (m.has(safeKey(key))) return false; m.set(key, new Uint8Array(bytes)); return true; },
  };
}
