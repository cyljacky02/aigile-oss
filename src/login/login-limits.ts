// 登入時猜錯太多次：同一個 IP 十分鐘內錯十次就先擋住；開了人機驗證的話，錯幾次之後要先通過驗證
import { ApiError } from "../api.ts";
import type { Captcha } from "./captcha.ts";

const WINDOW_MS = 10 * 60_000;
const MAX_KEPT = 5000;

interface Deps {
  maxFails: number;
  captcha: Pick<Captcha, "on" | "after" | "verify">;
}
/** 只看 IP，不看全站：別人亂試不能讓所有人都登不進來 */
const ipOf = ({ headers }: Request) =>
  headers.get("cf-connecting-ip") ||
  headers.get("x-forwarded-for")?.split(",")[0].trim() ||
  "local";

export function loginLimits({ maxFails, captcha }: Deps) {
  const fails = new Map<string, { start: number; count: number }>();
  function recent(req: Request) {
    const last = fails.get(ipOf(req));
    return last && Date.now() - last.start < WINDOW_MS ? last : null;
  }
  const needsCaptcha = (req: Request) =>
    captcha.on && (recent(req)?.count ?? 0) >= captcha.after;

  function count(req: Request) {
    const last = recent(req);
    if (last) last.count++;
    else fails.set(ipOf(req), { start: Date.now(), count: 1 });
    if (fails.size <= MAX_KEPT) return;
    for (const [ip, { start }] of fails)
      if (Date.now() - start >= WINDOW_MS) fails.delete(ip);
  }
  return {
    /** 錯太多次就丟 429 */
    assertAllowed(req: Request) {
      const last = recent(req);
      if (!last || last.count < maxFails) return;
      const left = last.start + WINDOW_MS - Date.now();
      throw new ApiError(
        429,
        "TOO_MANY_ATTEMPTS",
        "嘗試太多次，請 10 分鐘後再試",
        { retryAfter: Math.ceil(left / 1000) },
      );
    },
    async assertHuman(req: Request, token: unknown) {
      if (needsCaptcha(req)) await captcha.verify(token, req);
    },
    count,
    /** 算一次失敗，回傳要丟的錯誤；captchaRequired：下一次要先驗證 */
    failure(req: Request, code: string, message: string) {
      count(req);
      const captchaRequired = needsCaptcha(req);
      return new ApiError(400, code, message, { captchaRequired });
    },
  };
}
export type LoginLimits = ReturnType<typeof loginLimits>;
