// 背景工作：不擋回應，提交之後才用自己的交易做；失敗只記下來
import { failureOf } from "./db/client.ts";
interface Deps {
  /** request-transaction.ts 的 */
  run(work: () => Promise<unknown>): Promise<unknown>;
}

export function backgroundWork({ run }: Deps) {
  const pending = new Set<Promise<unknown>>();
  return {
    background(work: () => Promise<unknown>) {
      const running = run(work)
        .catch((error: Error) =>
          console.error("background failed:", failureOf(error)),
        )
        .finally(() => pending.delete(running));
      pending.add(running);
    },
    /** 測試用：等全部做完，包括做到一半又加進來的 */
    async flush() {
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
