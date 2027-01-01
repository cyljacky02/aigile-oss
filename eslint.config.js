// 檢查 React 前端（web/）與後端的 TypeScript（src/*.ts）；後端既有的 JavaScript 只查沒定義的名稱
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import hooks from "eslint-plugin-react-hooks";

/** 不准 import 符合的路徑；import() 是另一種語法，要分開擋 */
function noNode(pattern) {
  const message =
    "src/ 的功能只用 Web 標準 API。要用 Node 的放 src/node/，由 server-main.js 傳進來";
  return {
    "no-restricted-imports": [
      "error",
      { patterns: [{ regex: pattern.source, message }] },
    ],
    "no-restricted-syntax": [
      "error",
      { selector: `ImportExpression[source.value=${pattern}]`, message },
    ],
  };
}

export default tseslint.config(
  {
    ignores: [
      "**/*",
      "!web/",
      "!web/**",
      "!src/",
      "!src/**/",
      "!src/**/*.{ts,js}",
    ],
  },
  // core.js 是一個大函式，搬走一段很容易留下沒定義的名稱，要執行到那一行才會壞
  {
    files: ["src/**/*.js"],
    languageOptions: {
      globals: Object.fromEntries(
        "AbortController AbortSignal Buffer CompressionStream DecompressionStream File FormData Headers ReadableStream Request Response TextDecoder TextEncoder TransformStream URL URLSearchParams WebSocket atob btoa clearInterval clearTimeout console crypto fetch performance process queueMicrotask setInterval setTimeout structuredClone"
          .split(" ")
          .map((name) => [name, "readonly"]),
      ),
    },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    rules: { "no-undef": "error" },
  },
  {
    files: ["web/**/*.{ts,tsx}", "src/**/*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    // 不再有單一大檔：超過 1000 行（不含空行與註解）就擋，不開例外
    rules: {
      "max-lines": [
        "error",
        { max: 1000, skipBlankLines: true, skipComments: true },
      ],
    },
  },
  // 功能的程式只用 Web 標準 API：要用 Node 的放 src/node/，由 server-main.js 載入後傳進來（scripts/node-boundary-test.js 證明擋得住）
  {
    files: ["src/**/*.{ts,js}"],
    ignores: ["src/node/**"],
    rules: noNode(/^node:|(^|\/)node\//),
  },
  // 交易和還原鎖要知道「現在是哪個請求」，只有它們可以用 AsyncLocalStorage
  {
    files: ["src/request-transaction.ts", "src/restore-write-guard.ts"],
    rules: noNode(/^node:(?!async_hooks$)|(^|\/)node\//),
  },
  // 兩份 tsconfig：src/ 沒有 Node 的型別，src/node/ 有
  {
    files: ["src/**/*.ts"],
    ignores: ["src/node/**"],
    languageOptions: { parserOptions: { project: "./src/tsconfig.json" } },
  },
  {
    files: ["src/node/**/*.ts"],
    languageOptions: { parserOptions: { project: "./src/node/tsconfig.json" } },
  },
  // 忘了 await 的 Drizzle 查詢不會執行，也不會報錯
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        { checkThenables: true },
      ],
    },
  },
  // 長度跟著資料表走
  {
    files: ["src/db/schema.ts"],
    rules: { "max-lines": "off" },
  },
  // 外框（第一次開網頁一定會下載的程式）只能 import 功能的 index（輕介面）：頁面、彈窗由 index 用 lazyPage／lazyModal 匯出，
  // 直接 import 功能裡的檔案會把整頁程式拉回第一包（scripts/web-bundle-budget-test.js 量大小）
  {
    files: [
      "web/src/main.tsx",
      "web/src/app/routes.tsx",
      "web/src/app/auth-gate.tsx",
      "web/src/app/ask-ai.tsx",
      "web/src/app/shell/**/*.{ts,tsx}",
      "web/src/shared/**/*.{ts,tsx}",
    ],
    ignores: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(^|/)features/[^/]+/.+",
              allowTypeImports: true,
              message:
                "外框只能 import 功能的 index（features/<名稱>）；頁面與彈窗請在 index 用 lazyPage／lazyModal 匯出，輕的函式、hook 直接從 index 匯出",
            },
          ],
        },
      ],
    },
  },
  // hooks 規則只看畫面程式（e2e 的 Playwright fixture 有同名的 use）
  {
    files: ["web/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    rules: hooks.configs.recommended.rules,
  },
);
