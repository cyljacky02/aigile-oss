// 主密鑰：模型金鑰、雲端 AI 的 Token、程式庫金鑰都用它加密再存。它自己不放在資料庫：
// 有設環境變數 AIGILE_MASTER_KEY 就用那個，沒有就在第一次要存金鑰時產生，放在檔案區
import { ApiError } from "../api.ts";
import { ModelError } from "./model-client.ts";
import { failureOf } from "../db/client.ts";

const PATH = "_secrets/model-master-key";
const VERSION = "v1";

export interface Files {
  read(path: string): Promise<Uint8Array | null>;
  /** 已經有就不動，兩台伺服器同時建才會拿到同一把 */
  create(path: string, bytes: Uint8Array): Promise<unknown>;
}
interface Deps {
  /** 環境變數給的 */
  given?: string;
  /** 沒有檔案區是 null；有的檔案區沒有這兩個功能，不能放主密鑰 */
  storage: Partial<Files> | null;
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: BufferSource) => new TextDecoder().decode(bytes);
const toBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

async function cipherKey(master: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    encode(`aigile-model-key|${master}`),
  );
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
const undecryptable = () =>
  new ModelError(
    "key",
    0,
    "金鑰解不開（主密鑰換過或遺失），請按「換金鑰」重貼",
  );

export function masterKey({ given, storage }: Deps) {
  const files = storage?.read && storage.create ? (storage as Files) : null;
  let kept: string | null = null;
  /** 讀不到就丟錯，不能當成「沒有」：會產生新的一把，舊的金鑰全部解不開 */
  async function read(create: boolean) {
    if (given) return String(given);
    if (kept || !files) return kept;
    let bytes = await files.read(PATH);
    if (!bytes && create) {
      const fresh = crypto.getRandomValues(new Uint8Array(32));
      await files.create(PATH, encode(toBase64(fresh)));
      bytes = await files.read(PATH); // 別台先建好的話，用它那把
    }
    if (bytes) kept = decode(bytes as Uint8Array<ArrayBuffer>).trim();
    return kept;
  }
  const reportUnread = (error: Error) =>
    console.error("master key read failed:", failureOf(error));

  /** 存的格式：v1:<隨機數>:<密文> */
  async function encrypt(text: string) {
    const master = await read(true).catch((error: Error) => {
      reportUnread(error);
      throw new ApiError(
        503,
        "MASTER_KEY_UNAVAILABLE",
        "暫時讀不到主密鑰，請稍後再試。",
      );
    });
    if (!master)
      throw new ApiError(
        503,
        "MASTER_KEY_MISSING",
        "還不能存 API 金鑰：伺服器沒有地方放主密鑰。",
      );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await cipherKey(master),
      encode(text),
    );
    return [VERSION, toBase64(iv), toBase64(new Uint8Array(sealed))].join(":");
  }
  /** 沒有存是空字串 */
  async function decrypt(saved: string | null | undefined) {
    if (!saved) return "";
    const [version, iv = "", sealed = ""] = String(saved).split(":");
    const master = await read(false).catch((error: Error) => {
      reportUnread(error);
      // 暫時的：之後會再試，不當成金鑰壞了
      throw new ModelError("unreachable", 0, "暫時讀不到主密鑰");
    });
    if (version !== VERSION || !master) throw undecryptable();
    try {
      const text = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: fromBase64(iv) },
        await cipherKey(master),
        fromBase64(sealed),
      );
      return decode(text);
    } catch {
      throw undecryptable();
    }
  }
  /** 網址的簽章，64 個十六進位字 */
  async function sign(text: string) {
    const master = await read(true);
    if (!master)
      throw new ApiError(503, "MASTER_KEY_MISSING", "伺服器沒有地方放主密鑰。");
    const key = await crypto.subtle.importKey(
      "raw",
      encode(`aigile-sign|${master}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign("HMAC", key, encode(text));
    return Array.from(new Uint8Array(signature), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  }
  return {
    /** env：環境變數；auto：自己產生；沒有地方放是 null */
    source: given ? "env" : files ? "auto" : null,
    encrypt,
    decrypt,
    sign,
  };
}
export type MasterKey = ReturnType<typeof masterKey>;
