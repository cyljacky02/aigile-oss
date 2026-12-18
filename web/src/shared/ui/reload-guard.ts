// 程式檔抓不到時要不要自動重新整理（load-boundary.tsx 用）：30 秒內只自動重整一次。
// 「剛剛重整過」記在 sessionStorage；記不住（無痕、擋網站資料、配額滿）就不自動重整，
// 否則每次重整後都當成第一次，會一直重整下去——改顯示「重新整理」按鈕讓使用者自己按
export const RELOAD_KEY = 'aigile-chunk-reload';
export const RELOAD_GAP = 30_000;

export interface GuardStore {
  get: (key: string) => string | null;
  set: (key: string, value: string) => void;
}

/** 回 true 表示可以自動重整（已經記下這次的時間，而且讀得回來） */
export function shouldAutoReload(store: GuardStore, now: number): boolean {
  const last = Number(store.get(RELOAD_KEY)) || 0;
  if (now - last < RELOAD_GAP) return false;
  const stamp = String(now);
  store.set(RELOAD_KEY, stamp);
  return store.get(RELOAD_KEY) === stamp;
}
