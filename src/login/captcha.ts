// 人機驗證（Cloudflare Turnstile）。兩個金鑰都設了才開：自己註冊一定要驗證，登入失敗太多次之後也要
import { ApiError } from "../api.ts";
import { outsideTransaction } from "../request-transaction.ts";

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 8000;
const MAX_TOKEN = 2048;

export interface CaptchaConfig {
  turnstileSiteKey?: string;
  turnstileSecret?: string;
  /** 測試把驗證網址指到本機 */
  turnstileVerifyUrl?: string;
  turnstileAfterFails?: number | string;
}

/** 訪客的 IP；程式裡直接呼叫時沒有 */
export const clientIp = ({ headers }: Request) =>
  headers.get("cf-connecting-ip") ||
  headers.get("x-forwarded-for")?.split(",")[0].trim() ||
  "";

export function captcha(config: CaptchaConfig) {
  const siteKey = String(config.turnstileSiteKey || "");
  const secret = String(config.turnstileSecret || "");
  const url = String(config.turnstileVerifyUrl || VERIFY_URL);
  const on = !!(siteKey && secret);
  const failure = (status: 403 | 503, code: string, message: string) =>
    new ApiError(status, code, message, { captchaRequired: true });

  async function ask(token: string, ip: string) {
    const form = new URLSearchParams({
      secret,
      response: token.slice(0, MAX_TOKEN),
    });
    if (ip) form.set("remoteip", ip);
    const response = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const { success } = (await response.json()) as { success?: boolean };
    return success === true;
  }
  async function verify(token: unknown, req: Request) {
    if (!on) return;
    if (!token) throw failure(403, "CAPTCHA_REQUIRED", "請先完成人機驗證");
    let isHuman: boolean;
    try {
      isHuman = await outsideTransaction(() =>
        ask(String(token), clientIp(req)),
      );
    } catch (error) {
      // 不印 token 和金鑰
      console.error(
        "turnstile verify failed:",
        error instanceof Error ? error.message : error,
      );
      throw failure(
        503,
        "CAPTCHA_UNAVAILABLE",
        "人機驗證服務暫時連不上，請稍後再試",
      );
    }
    if (!isHuman)
      throw failure(
        403,
        "CAPTCHA_FAILED",
        "人機驗證沒有通過或已過期，請重新驗證",
      );
  }
  return {
    on,
    siteKey,
    /** 同一個 IP 登入失敗幾次之後要驗證 */
    after: Math.max(Number(config.turnstileAfterFails) || 3, 1),
    verify,
  };
}
export type Captcha = ReturnType<typeof captcha>;
