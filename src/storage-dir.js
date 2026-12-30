// 專案文件區的檔案本體存放處：DATA_DIR/docs 資料夾。
// 介面：put(key, bytes, { mime, name })、get(key) → Uint8Array|null、delete(key)、read(key)（讀取出錯會丟例外）、create(key, bytes)（已經有就回 false）
import fs from 'node:fs';
import path from 'node:path';

// key 只允許英數、底線、斜線、連字號（由程式產生，不含使用者輸入）
export const safeKey = key => { if (!/^[A-Za-z0-9_\-/]+$/.test(key) || key.includes('..')) throw new Error('bad storage key'); return key; };

export function dirStorage(dir) {
  const file = key => path.join(dir, ...safeKey(key).split('/'));
  return {
    async put(key, bytes) { const f = file(key); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, bytes); },
    async get(key) { try { return new Uint8Array(fs.readFileSync(file(key))); } catch { return null; } },
    async delete(key) { try { fs.unlinkSync(file(key)); } catch {} },
    async read(key) { try { return new Uint8Array(fs.readFileSync(file(key))); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }, // 只有「沒有這個檔」才回 null
    async create(key, bytes) { // 不存在才建立（wx＝已存在就失敗），兩份程式同時建只有一份成功
      const f = file(key); fs.mkdirSync(path.dirname(f), { recursive: true });
      try { fs.writeFileSync(f, bytes, { flag: 'wx', mode: 0o600 }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    },
  };
}
