// 專案文件區的檔案本體存放處：DATA_DIR/docs 資料夾。
import fs from "node:fs";
import path from "node:path";
import { safeKey } from "../storage-key.ts";

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

export function dirStorage(dir: string) {
  const fileOf = (key: string) => path.join(dir, ...safeKey(key).split("/"));
  return {
    async put(key: string, bytes: Uint8Array) {
      const file = fileOf(key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes);
    },
    async get(key: string) {
      try {
        return new Uint8Array(fs.readFileSync(fileOf(key)));
      } catch {
        return null;
      }
    },
    async delete(key: string) {
      try {
        fs.unlinkSync(fileOf(key));
      } catch {
        // 本來就沒有
      }
    },
    /** 只有「沒有這個檔」才回 null，讀取出錯會丟例外 */
    async read(key: string) {
      try {
        return new Uint8Array(fs.readFileSync(fileOf(key)));
      } catch (error) {
        if (codeOf(error) === "ENOENT") return null;
        throw error;
      }
    },
    /** 不存在才建立（wx＝已存在就失敗），已經有就回 false；兩份程式同時建只有一份成功 */
    async create(key: string, bytes: Uint8Array) {
      const file = fileOf(key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        return true;
      } catch (error) {
        if (codeOf(error) === "EEXIST") return false;
        throw error;
      }
    },
  };
}
