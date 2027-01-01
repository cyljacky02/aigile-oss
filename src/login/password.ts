// 密碼雜湊：PBKDF2-SHA256 加鹽慢雜湊（WebCrypto）。算的時候讓別的請求先寫入（outsideTransaction）。
// 存的格式：pbkdf2-sha256$次數$鹽$雜湊，次數寫在裡面，之後要調整也不影響舊密碼。
import { outsideTransaction } from "../request-transaction.ts";

const ITERATIONS = 100_000;
const encode = (text: string) => new TextEncoder().encode(text);
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const derive = (
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
) =>
  outsideTransaction(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations },
        key,
        256,
      ),
    );
  });

export async function hashPassword(password: string, iterations = ITERATIONS) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2-sha256$${iterations}$${toBase64(salt)}$${toBase64(await derive(password, salt, iterations))}`;
}

// 逐位比對（不因第一個不同就提早結束）
function same(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

export async function verifyPassword(password: unknown, stored: unknown) {
  const [algorithm, rounds, salt, hash] = String(stored || "").split("$");
  const iterations = Number(rounds);
  if (
    algorithm !== "pbkdf2-sha256" ||
    !(iterations > 0 && iterations <= ITERATIONS) ||
    !salt ||
    !hash
  )
    return false;
  try {
    return same(
      await derive(String(password), fromBase64(salt), iterations),
      fromBase64(hash),
    );
  } catch {
    return false;
  }
}

// 帳號：4～30 字，英文、數字、. _ -；不分大小寫（存小寫）
export const USERNAME_RULE = "帳號需為 4～30 字，只能用英文、數字、. _ -";
export const normUsername = (raw: unknown) =>
  String(raw ?? "")
    .trim()
    .toLowerCase();
export const validUsername = (name: string) => /^[a-z0-9._-]{4,30}$/.test(name);
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
