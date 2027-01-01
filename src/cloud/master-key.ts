// 主密鑰：模型金鑰、雲端 AI 的 Token、程式庫金鑰都用它加密再存。它自己不放在資料庫：
// 有設環境變數 AIGILE_MASTER_KEY 就用那個，沒有就在第一次要存金鑰時產生，放在檔案區
import { ApiError } from "../api.ts";
import { ModelError } from "./model-client.ts";
import { failureOf } from "../db/client.ts";
import { afterCommit } from "../request-transaction.ts";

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
  /**
   * 這個站用的是哪一把：資料庫只記指紋。還沒有就記下這個，回傳記著的那個。
   * replace：換成這個
   */
  register(fingerprint: string, replace?: boolean): Promise<string>;
}
/** 好幾台伺服器要用同一把，不然一台存的金鑰，另一台解不開 */
export const KEY_FINGERPRINT = "master_key_fingerprint";
const WRONG_KEY =
  "這台伺服器的主密鑰跟這個站用的不同。開好幾台時，每一台都要設同一個 AIGILE_MASTER_KEY";

const LOST =
  "舊的那把如果真的不見了，設 AIGILE_MASTER_KEY_RESET=1 啟動一次，之後模型金鑰、程式庫金鑰和外部連線的金鑰都要重新貼上";
class WrongKey extends Error {}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: BufferSource) => new TextDecoder().decode(bytes);
const toBase64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

/** 看不出主密鑰是什麼，只能比對是不是同一把 */
async function fingerprintOf(master: string) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    encode(`aigile-key-fingerprint|${master}`),
  );
  return toBase64(new Uint8Array(hash)).slice(0, 32);
}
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
async function open(master: string, iv: string, sealed: string) {
  const text = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(iv) },
    await cipherKey(master),
    fromBase64(sealed),
  );
  return decode(text);
}
const opens = async (master: string, saved: string) => {
  const [, iv = "", sealed = ""] = saved.split(":");
  return open(master, iv, sealed).then(
    () => true,
    () => false,
  );
};
const undecryptable = () =>
  new ModelError(
    "key",
    0,
    "金鑰解不開（主密鑰換過或遺失），請按「換金鑰」重貼",
  );

export function masterKey({ given, storage, register }: Deps) {
  const files = storage?.read && storage.create ? (storage as Files) : null;
  let kept: string | null = null;
  /** 確認過是這個站用的那一把 */
  let isSure = false;
  /** 讀不到就丟錯，不能當成「沒有」：會產生新的一把，舊的金鑰全部解不開 */
  async function find(create: boolean) {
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
  /** 找到之後，確認是這個站用的那一把 */
  async function read(create: boolean) {
    const master = await find(create);
    if (!master || isSure) return master;
    const mine = await fingerprintOf(master);
    if ((await register(mine)) !== mine) throw new WrongKey(WRONG_KEY);
    afterCommit(() => {
      isSure = true;
    });
    return master;
  }
  /**
   * 啟動時確認。對的、還沒用過主密鑰的都是 null，不對就回要告訴管理員的話。
   * reset：舊的那把真的不見了，改用現在這把。sealed：已經存的任何一筆，用來試
   */
  async function check({
    fingerprint,
    sealed,
    reset,
  }: {
    fingerprint: string | undefined;
    sealed: string | undefined;
    reset: boolean;
  }) {
    const master = await find(false);
    if (reset) {
      const next = await find(true);
      if (next) await register(await fingerprintOf(next), true);
      return null;
    }
    if (fingerprint) {
      if (!master)
        return `這個站存過金鑰，但這台伺服器沒有主密鑰。請設 AIGILE_MASTER_KEY，或放回原本的 DATA_DIR/docs/_secrets。${LOST}`;
      if ((await fingerprintOf(master)) !== fingerprint)
        return `${WRONG_KEY}。${LOST}`;
      return null;
    }
    // 第一次記指紋：設了環境變數，但已經存的其實是用檔案裡那把加密的
    const inFile = given ? await files?.read(PATH) : null;
    if (master && sealed && inFile && !(await opens(master, sealed))) {
      const old = decode(inFile as Uint8Array<ArrayBuffer>).trim();
      if (await opens(old, sealed))
        return "AIGILE_MASTER_KEY 不是這個站正在用的那一把。請拿掉這個設定，或改成 DATA_DIR/docs/_secrets/model-master-key 的內容";
    }
    if (master) await read(false);
    return null;
  }
  const reportUnread = (error: Error) =>
    console.error("master key read failed:", failureOf(error));

  /** 存的格式：v1:<隨機數>:<密文> */
  async function encrypt(text: string) {
    const master = await read(true).catch((error: Error) => {
      reportUnread(error);
      if (error instanceof WrongKey)
        throw new ApiError(503, "MASTER_KEY_MISMATCH", error.message);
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
      if (error instanceof WrongKey) throw undecryptable();
      // 暫時的：之後會再試，不當成金鑰壞了
      throw new ModelError("unreachable", 0, "暫時讀不到主密鑰");
    });
    if (version !== VERSION || !master) throw undecryptable();
    try {
      return await open(master, iv, sealed);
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
    check,
  };
}
export type MasterKey = ReturnType<typeof masterKey>;
