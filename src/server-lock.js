// 每個伺服器程序用一條專用連線握著一把 Postgres 工作階段鎖，直到程序結束：
// - 一般啟動握共用鎖，可以同時有好幾個
// - PROJECT_CLAIM_WRITES=1 要獨占鎖，拿到就證明沒有別的伺服器在用這個資料庫
// 連線斷掉鎖就沒了，所以斷線時立刻通知，重新拿到之後再通知一次。
// 工作階段鎖不能經過 transaction 模式的連線池（例如 PgBouncer），DATABASE_URL 要用直連或 session 模式。
const LOCK = 764139;
const RETRY_MS = 1000;

/** @returns {Promise<{ others: number, close(): Promise<void> }>} 拿不到鎖就丟 code: 'SERVER_LOCKED' */
export async function holdServerLock({ connect, schema = 'public', exclusive = false, onLost = () => {}, onBack = async () => {}, onRefused = () => {} }) {
  let client = null, closed = false, timer = null;

  async function take() {
    const next = await connect();
    let lost = false;
    const drop = () => {
      if (lost) return;
      lost = true;
      if (closed || client !== next) return;
      client = null;
      onLost();
      timer = setTimeout(retry, RETRY_MS);
    };
    next.on('error', drop);
    next.on('end', drop);
    try {
      const { rows: [{ ok }] } = await next.query(`SELECT pg_try_advisory_lock${exclusive ? '' : '_shared'}($1, hashtext($2)) AS ok`, [LOCK, schema]);
      if (!ok) throw Object.assign(new Error(exclusive ? '還有其他伺服器在用這個資料庫' : '另一個伺服器正在獨占這個資料庫'), { code: 'SERVER_LOCKED' });
      const { rows: [{ n }] } = await next.query(`SELECT COUNT(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid::bigint = $1 AND objid::bigint = hashtext($2)::bigint & 4294967295`, [LOCK, schema]);
      if (lost) throw new Error('鎖的連線中斷');
      client = next;
      return Number(n);
    } catch (error) {
      lost = true;
      await next.end().catch(() => {});
      throw error;
    }
  }

  async function retry() {
    if (closed) return;
    try {
      await take();
      await onBack();
    } catch (error) {
      if (closed) return;
      if (error.code === 'SERVER_LOCKED') return onRefused(error);
      if (!client) timer = setTimeout(retry, RETRY_MS);
      else console.error('重新啟用失敗', error);
    }
  }

  const others = await take();
  return {
    others,
    async close() {
      closed = true;
      clearTimeout(timer);
      await client?.end().catch(() => {});
    },
  };
}
