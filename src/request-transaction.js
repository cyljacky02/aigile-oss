// 一個會寫入的請求＝一個資料庫交易：做到一半停掉就整個回復，回應和即時通知都等提交之後才送。
// 很多設定是整份讀出、改一格、整份寫回，兩個請求交錯會互相蓋掉，所以交易一開始就拿資料庫的鎖，一次只有一個在寫。
// 鎖在資料庫裡，斷線或程式當掉時 Postgres 自己放掉。
import { AsyncLocalStorage } from 'node:async_hooks';

const LOCK = 764140;
const MAX_IDLE_MS = 30_000; // 交易裡忘了包 outsideTransaction 就去等外部服務：最多擋這麼久，資料庫會切斷它
const active = new AsyncLocalStorage();

/** db-pg.js 用：目前的請求在這個連線池上的交易；沒有就是 null */
export const transactionOn = pool => { const t = active.getStore(); return t?.pool === pool && t.open ? t : null; };

async function begin(t) {
  await t.seat.take();
  try {
    t.client = await t.pool.connect();
    t.client.on('error', t.dropped); // 連線中斷時查詢自己會丟錯；沒有人聽 error 的話，整個程式會結束
    await t.client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await t.client.query(`SET LOCAL idle_in_transaction_session_timeout = ${MAX_IDLE_MS}`);
    await t.client.query('SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))', [LOCK]);
    t.queue = Promise.resolve();
    t.open = true;
  } catch (error) { release(t, error); throw error; }
}
function release(t, error) {
  t.client?.off('error', t.dropped);
  t.client?.release(error); // 有錯就丟掉這條連線，不還給別人用
  t.client = null;
  t.seat.give();
}
/** keep：提交還是回復。之後才送通知、清快取 */
async function end(t, keep) {
  t.open = false; // 之後才來的查詢不算這個交易的
  await t.queue;
  let failed;
  try { await t.client.query(keep ? 'COMMIT' : 'ROLLBACK'); } catch (error) { failed = error; }
  release(t, failed);
  const settled = t.settled.splice(0), committed = t.committed.splice(0);
  for (const work of settled) work();
  if (failed && keep) { for (const { skipped } of committed) skipped?.(); throw failed; }
  for (const { work, skipped } of committed) if (keep) work(); else skipped?.();
}

/** 連線池要留幾條給讀取：等鎖的寫入也佔著連線，不能把池子佔滿 */
function seats(count) {
  const waiting = [];
  let free = count;
  return {
    take: () => (free > 0 ? void free-- : new Promise(resolve => waiting.push(resolve))),
    give: () => { const next = waiting.shift(); if (next) next(); else free++; },
    full: () => free < 1,
  };
}

/** expected(error)：這是正常的拒絕（例如 401、409），已經寫的要留著，像登入失敗次數。其他錯誤整個回復 */
export function requestTransactions(db, { expected = () => false } = {}) {
  const { pool } = db, seat = seats(Math.max(1, Math.floor(pool.options.max / 2)));
  /** 已經在交易裡就直接執行（API 裡再呼叫另一支） */
  async function run(work) {
    if (active.getStore()?.live) return work();
    const t = { pool, seat, live: true, open: false, client: null, dropped: () => {}, queue: null, committed: [], settled: [] };
    let result, error;
    await begin(t);
    try { result = await active.run(t, work); } catch (e) { error = e ?? new Error('unknown'); }
    t.live = false;
    if (t.open) await end(t, !error || expected(error));
    if (error) throw error;
    return result;
  }
  return {
    run,
    /** 背景工作：等目前的請求提交之後，用自己的交易做；請求回復了就不做 */
    background: work => new Promise((resolve, reject) => afterCommit(() => active.exit(() => run(work).then(resolve, reject)), resolve)),
    /** 有沒有寫入在等位子 */
    busy: () => seat.full(),
  };
}

/** 提交之後才做：對外的通知。交易回復就不做，改呼叫 skipped；不在交易裡就馬上做 */
export function afterCommit(work, skipped) {
  const t = active.getStore();
  if (t?.live) t.committed.push({ work: () => active.exit(work), skipped }); else work();
}
/** 目前的交易；給記憶體快取分辨「正在改的是不是我」 */
export const currentTransaction = () => { const t = active.getStore(); return t?.live ? t : null; };
/** 提交或回復之後都要做：清掉交易期間的快取 */
export const afterSettled = work => currentTransaction()?.settled.push(work);

/**
 * 等資料庫以外的東西（模型、Webhook、公司目錄、密碼雜湊…）：先提交前面寫的，回來再開新的交易，不然一次慢的外部呼叫會擋住全站。
 * work 裡不要讀出資料再改寫。一個請求一次只能等一個，同時的幾個要包在同一個裡面。
 */
export async function outsideTransaction(work) {
  const t = currentTransaction();
  if (!t) return work();
  if (!t.open) throw new Error('同一個請求同時用了兩個 outsideTransaction');
  await end(t, true);
  try { return await active.exit(work); }
  finally { if (t.live) await begin(t); }
}
