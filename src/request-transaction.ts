// 一個會寫入的請求＝一個資料庫交易：做到一半停掉就整個回復，回應和即時通知都等提交之後才送。
// 很多設定是整份讀出、改一格、整份寫回，兩個請求交錯會互相蓋掉，所以交易一開始就拿資料庫的鎖，一次只有一個在寫。
// 鎖在資料庫裡，斷線或程式當掉時 Postgres 自己放掉。
import { AsyncLocalStorage } from "node:async_hooks";
import type { QueryResult } from "./guarded-writes.ts";

const LOCK = 764140;
/** 交易裡忘了包 outsideTransaction 就去等外部服務：最多擋這麼久，資料庫會切斷它 */
const MAX_IDLE_MS = 30_000;

/** 送給 pg 的一句 */
export interface Query {
  text: string;
  values?: unknown[];
}
/** 從連線池借來的一條連線（pg 的 PoolClient 用到的部分） */
export interface Connection {
  query(query: string | Query, values?: unknown[]): Promise<QueryResult>;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  /** 有給錯誤就丟掉這條連線 */
  release(error?: Error): void;
}
/** pg 的 Pool 用到的部分 */
export interface Pool {
  connect(): Promise<Connection>;
  options: { max: number };
}
interface Transaction {
  pool: Pool;
  seat: Seats;
  /** 請求還在做。等外部服務時也是 true */
  live: boolean;
  /** 資料庫的交易開著。等外部服務時是 false */
  open: boolean;
  client: Connection | null;
  dropped(): void;
  /** 一條連線一次只能做一件事，照順序排在這後面 */
  queue: Promise<unknown> | null;
  committed: { work(): void; skipped?(): void }[];
  settled: (() => void)[];
}
/** open 是 true 的時候，連線和排隊一定有 */
export interface OpenTransaction extends Transaction {
  client: Connection;
  queue: Promise<unknown>;
}
const isOpen = (t: Transaction): t is OpenTransaction => t.open;
const active = new AsyncLocalStorage<Transaction>();

/** node/db-pg.ts 用：目前的請求在這個連線池上的交易；沒有就是 null */
export const transactionOn = (pool: Pool) => {
  const t = active.getStore();
  return t?.pool === pool && isOpen(t) ? t : null;
};

async function begin(t: Transaction) {
  await t.seat.take();
  try {
    const client = (t.client = await t.pool.connect());
    client.on("error", t.dropped); // 連線中斷時查詢自己會丟錯；沒有人聽 error 的話，整個程式會結束
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      `SET LOCAL idle_in_transaction_session_timeout = ${MAX_IDLE_MS}`,
    );
    await client.query(
      "SELECT pg_advisory_xact_lock($1, hashtext(current_schema()))",
      [LOCK],
    );
    t.queue = Promise.resolve();
    t.open = true;
  } catch (error) {
    release(t, error as Error);
    throw error;
  }
}
function release(t: Transaction, error?: Error) {
  t.client?.off("error", t.dropped);
  t.client?.release(error); // 有錯就丟掉這條連線，不還給別人用
  t.client = null;
  t.seat.give();
}
/** keep：提交還是回復。之後才送通知、清快取 */
async function end(t: OpenTransaction, keep: boolean) {
  t.open = false; // 之後才來的查詢不算這個交易的
  await t.queue;
  let failed: Error | undefined;
  try {
    await t.client.query(keep ? "COMMIT" : "ROLLBACK");
  } catch (error) {
    failed = error as Error;
  }
  release(t, failed);
  // 先拿出來再做：等外部服務的請求會再開一個交易，這次的通知不能留到下次
  const settled = t.settled.splice(0);
  const committed = t.committed.splice(0);
  for (const work of settled) work();
  if (failed && keep) {
    for (const { skipped } of committed) skipped?.();
    throw failed;
  }
  for (const { work, skipped } of committed)
    if (keep) work();
    else skipped?.();
}

interface Seats {
  take(): Promise<void> | void;
  give(): void;
  full(): boolean;
}
/** 連線池要留幾條給讀取：等鎖的寫入也佔著連線，不能把池子佔滿 */
function seats(count: number): Seats {
  const waiting: (() => void)[] = [];
  let free = count;
  return {
    take: () =>
      free > 0
        ? void free--
        : new Promise<void>((resolve) => waiting.push(resolve)),
    give: () => {
      const next = waiting.shift();
      if (next) next();
      else free++;
    },
    full: () => free < 1,
  };
}

/** expected(error)：這是正常的拒絕（例如 401、409），已經寫的要留著，像登入失敗次數。其他錯誤整個回復 */
export function requestTransactions(
  db: { pool: Pool },
  { expected = () => false }: { expected?: (error: unknown) => boolean } = {},
) {
  const { pool } = db;
  const seat = seats(Math.max(1, Math.floor(pool.options.max / 2)));
  /** 已經在交易裡就直接執行（API 裡再呼叫另一支） */
  async function run<Result>(
    work: () => Result | Promise<Result>,
  ): Promise<Result> {
    if (active.getStore()?.live) return work();
    const t: Transaction = {
      pool,
      seat,
      live: true,
      open: false,
      client: null,
      dropped: () => {},
      queue: null,
      committed: [],
      settled: [],
    };
    let result!: Result; // 沒有 error 就一定有
    let error: unknown;
    await begin(t);
    try {
      result = await active.run(t, work);
    } catch (e) {
      error = e ?? new Error("unknown");
    }
    t.live = false;
    if (isOpen(t)) await end(t, !error || expected(error));
    if (error) throw error;
    return result;
  }
  return {
    run,
    /** 背景工作：等目前的請求提交之後，用自己的交易做；請求回復了就不做，結果是 undefined */
    background: <Result>(work: () => Result | Promise<Result>) =>
      new Promise<Result | undefined>((resolve, reject) =>
        afterCommit(
          () => void active.exit(() => run(work).then(resolve, reject)),
          () => resolve(undefined),
        ),
      ),
    /** 有沒有寫入在等位子 */
    busy: () => seat.full(),
  };
}

/** 提交之後才做：對外的通知。交易回復就不做，改呼叫 skipped；不在交易裡就馬上做 */
export function afterCommit(work: () => void, skipped?: () => void) {
  const t = active.getStore();
  if (t?.live) t.committed.push({ work: () => active.exit(work), skipped });
  else work();
}
/** 目前的交易；給記憶體快取分辨「正在改的是不是我」 */
export const currentTransaction = () => {
  const t = active.getStore();
  return t?.live ? t : null;
};
/** 提交或回復之後都要做：清掉交易期間的快取 */
export const afterSettled = (work: () => void) =>
  currentTransaction()?.settled.push(work);

/**
 * 等資料庫以外的東西（模型、Webhook、公司目錄、密碼雜湊…）：先提交前面寫的，回來再開新的交易，不然一次慢的外部呼叫會擋住全站。
 * work 裡不要讀出資料再改寫。一個請求一次只能等一個，同時的幾個要包在同一個裡面。
 */
export async function outsideTransaction<Result>(
  work: () => Result | Promise<Result>,
): Promise<Result> {
  const t = currentTransaction();
  if (!t) return work();
  if (!isOpen(t)) throw new Error("同一個請求同時用了兩個 outsideTransaction");
  await end(t, true);
  try {
    return await active.exit(work);
  } finally {
    if (t.live) await begin(t); // 請求已經結束（沒有人等這個 work）就不再開
  }
}
