// 一次只讓一個會寫入的請求跑。很多 API 先讀出整份設定、改一格、再整份寫回，中間都要等資料庫；兩個請求交錯時，後寫的會蓋掉先寫的。
// 只管同一個程序裡的請求。單句 SQL 和一個 batch 的完整性由資料庫交易負責。
// 等資料庫以外的東西（模型、Webhook、公司目錄、密碼雜湊…）時要包在 whileWaiting 裡，讓別人先寫，不然一次慢的外部呼叫會擋住全站。
import { AsyncLocalStorage } from 'node:async_hooks';

const holding = new AsyncLocalStorage();

/** maxHoldMs：外部呼叫忘了包 whileWaiting 時，最多擋這麼久就放行並記一筆錯誤 */
export function createWriteTurns({ maxHoldMs = 30_000 } = {}) {
  let last = Promise.resolve();
  async function take(label) {
    const before = last;
    let release;
    last = new Promise(resolve => { release = resolve; });
    await before;
    const timer = setTimeout(() => { console.error(`寫入佔用超過 ${maxHoldMs / 1000} 秒，先讓其他請求寫入：${label}`); release(); }, maxHoldMs);
    timer.unref();
    return () => { clearTimeout(timer); release(); };
  }
  /** 輪到了才執行 work。已經輪到自己時（例如 API 裡再呼叫另一支）直接執行 */
  async function run(label, work) {
    if (holding.getStore()?.open) return work();
    const turn = { open: true, take: () => take(label), release: await take(label), back: null };
    try { return await holding.run(turn, work); }
    finally { turn.open = false; turn.release?.(); }
  }
  /** 背景工作：不跟著目前的請求，自己排一次 */
  const apart = (label, work) => holding.exit(() => run(label, work));
  return { run, apart };
}

/** 等外部服務：先放行，回來再排隊。同一個請求可以同時等好幾個 */
export async function whileWaiting(work) {
  const turn = holding.getStore();
  if (!turn?.open) return work();
  if (turn.release) { turn.release(); turn.release = turn.back = null; }
  try { return await work(); }
  finally {
    if (turn.open && !turn.release) {
      await (turn.back ??= turn.take().then(release => { if (turn.open) turn.release = release; else release(); }));
    }
  }
}
