// 新站的預設管理員：還沒有任何人的時候，第一個請求先建好他才繼續
import { ApiError } from "../api.ts";
import { outsideTransaction } from "../request-transaction.ts";

/** create：已經有人就什麼都不做 */
export function defaultAdmin(create: () => Promise<unknown>) {
  let isReady = false;
  /** 同時來的請求等同一次；失敗的話下一個請求再試 */
  let running: Promise<void> | undefined;
  async function prepare() {
    try {
      await create();
      isReady = true;
    } catch (error) {
      running = undefined;
      console.error("預設管理員初始化失敗", error);
      throw new ApiError(503, "ADMIN_SETUP_FAILED", "無法初始化預設管理員");
    }
  }
  return async () => {
    if (!isReady) await outsideTransaction(() => (running ??= prepare()));
  };
}
