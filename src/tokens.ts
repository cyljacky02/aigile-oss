// 編號、Token、雜湊和時間
import { DEVICE_PREFIX } from "./login/sessions.ts";

const LETTERS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export const nowIso = () => new Date().toISOString();
export const randomBytes = (count: number) =>
  crypto.getRandomValues(new Uint8Array(count));
/** 例如 msg_ 加 16 個英數字 */
export const randId = (prefix: string, length = 16) =>
  `${prefix}_${Array.from(randomBytes(length), (byte) => LETTERS[byte % LETTERS.length]).join("")}`;
export async function sha256(data: string | Uint8Array) {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>, // 都是自己配置的記憶體，不是共用的
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
/** dv_ 開頭的會被當成裝置登入，剛好抽到就重抽，不然這個 Token 一發出來就不能用 */
export function newToken() {
  for (;;) {
    const token = base64url(randomBytes(32));
    if (!token.startsWith(DEVICE_PREFIX)) return token;
  }
}
/** 登入碼和 AI Token 只存雜湊，資料庫外流也拿不到能用的。原文只在產生當下給一次 */
export const tokenKey = async (token: string) => `h:${await sha256(token)}`;
