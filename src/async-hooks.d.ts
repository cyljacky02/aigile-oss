// src/ 沒有 Node 的型別。只開這一個：請求的交易和還原鎖要知道「現在是哪個請求」，Deno、Bun、Workers 也都有它。
// eslint.config.js 限制只有那兩個檔案能 import。src/node/ 用 @types/node 的完整型別再檢查一次
declare module "node:async_hooks" {
  export class AsyncLocalStorage<Store> {
    getStore(): Store | undefined;
    run<Result>(store: Store, callback: () => Result): Result;
    exit<Result>(callback: () => Result): Result;
  }
}
