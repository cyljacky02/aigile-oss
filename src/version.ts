// 目前版本（後端用：備份檔記版本、管理頁比對新版本）。要跟 package.json 一樣（version-test 會檢查）
export const APP_VERSION = "3.1.3";

// 比較版本號 a、b（1.2.3）：a 新回正數、一樣回 0、舊回負數；看不懂的當 0.0.0
export function cmpVersion(a: unknown, b: unknown) {
  const numbersOf = (version: unknown) =>
    (/^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || "")) || [0, 0, 0, 0])
      .slice(1, 4)
      .map(Number);
  const x = numbersOf(a);
  const y = numbersOf(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
