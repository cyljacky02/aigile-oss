// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 公司目錄的錯誤：給人看之前拿掉密碼，以及哪些不用換一台再試

/** 給人看的錯誤 */
interface DirectoryError extends Error {
  code?: string;
  /** 原本錯誤的種類 */
  causeName?: string;
  nonRetryable?: boolean;
}
/** 套件和網路丟出來的什麼都有可能，所以欄位一個一個檢查 */
const detailsOf = (error: unknown) =>
  (error ?? {}) as Partial<
    Record<"message" | "code" | "name" | "nonRetryable", unknown>
  >;

/** 換一台 DC 也一樣，不要再試 */
export const isNonRetryable = (error: unknown) =>
  Boolean(detailsOf(error).nonRetryable);
export const codeOf = (error: unknown) => detailsOf(error).code || null;

export class NonRetryableDirectoryError extends Error {
  nonRetryable = true;
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export const withCode = (message: string, code: string) =>
  Object.assign(new Error(message), { code });
export const timedOut = (message: string) => withCode(message, "ETIMEDOUT");

/** 拿掉訊息裡的密碼和控制字元，只留下短訊息、代碼和種類 */
export function sanitizeDirectoryError(
  error: unknown,
  secrets: unknown[] = [],
): DirectoryError {
  const given = detailsOf(error);
  let message =
    typeof given.message === "string"
      ? given.message
      : String(error ?? "Directory error");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      message = message.split(secret).join("[REDACTED]");
    }
  }
  message =
    message
      // eslint-disable-next-line no-control-regex -- 控制字元會弄亂日誌
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240) || "Directory error";
  const safe: DirectoryError = new Error(message);
  if (typeof given.code === "string" && /^[A-Z0-9_]+$/.test(given.code))
    safe.code = given.code;
  if (typeof given.name === "string" && given.name !== "Error")
    safe.causeName = given.name;
  return safe;
}

/** start 延後執行：剩餘時間 <= 0 時絕不送出網路請求或密碼 */
export function runWithTimeout<Result>(
  start: () => Result | Promise<Result>,
  ms: number,
  onTimeout: (() => unknown) | null,
  message: string,
): Promise<Result> {
  /** 收拾失敗不能蓋掉「逾時」 */
  const cleanUp = () => {
    try {
      onTimeout?.();
    } catch {
      // 連線可能已經關了
    }
  };
  if (ms <= 0) {
    cleanUp();
    return Promise.reject(timedOut(message));
  }
  let timer: NodeJS.Timeout;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      cleanUp();
      reject(timedOut(message));
    }, ms);
  });
  // 逾時之後才來的失敗，race 已經接住，不會變成沒人處理的錯誤
  return Promise.race([Promise.resolve().then(start), expired]).finally(() =>
    clearTimeout(timer),
  );
}
