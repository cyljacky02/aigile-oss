// 每個伺服器程序用一條專用連線握著一把 Postgres 工作階段鎖，直到程序結束：
// - 一般啟動握共用鎖，可以同時有好幾個
// - PROJECT_CLAIM_WRITES=1 要獨占鎖，拿到就證明沒有別的伺服器在用這個資料庫
// 連線斷掉鎖就沒了：先停用，再一直重試，拿回鎖並重新核對後才恢復。
// 工作階段鎖不能經過 transaction 模式的連線池（例如 PgBouncer），DATABASE_URL 要用直連或 session 模式。
const LOCK = 764139;
const RETRY_MS = 1000, BEAT_MS = 5000, BEAT_LIMIT_MS = 5000;

/**
 * onLost：鎖沒了。onRefused：一般伺服器發現別人正在獨占，不能再寫了。
 * 啟動時拿不到鎖就丟 code: 'SERVER_LOCKED'
 */
export async function holdServerLock({ connect, schema = 'public', exclusive = false, onLost = () => {}, onRefused = () => {} }) {
  let held = null, closed = false, others = 0, session = null, prepare = async () => () => {};

  /** 連線、拿鎖、重新核對，全部成功才算數；中間斷線或失敗就放掉這條連線 */
  async function take() {
    const client = await connect();
    let alive = true, beat = null;
    const gone = () => {
      if (!alive) return;
      alive = false;
      clearTimeout(beat);
      client.connection.stream.destroy(); // 對方沒回應時，正常的道別會一直等
      if (held !== client) return;
      held = null;
      if (closed) return;
      onLost();
      void retry();
    };
    client.on('error', gone);
    client.on('end', gone);
    const listen = () => {
      beat = setTimeout(async () => {
        const limit = setTimeout(gone, BEAT_LIMIT_MS);
        await client.query('SELECT 1').catch(gone);
        clearTimeout(limit);
        if (alive) listen();
      }, BEAT_MS);
      beat.unref();
    };
    try {
      // 網路斷掉、對方沒收到道別時，讓資料庫半分鐘內放掉這把鎖，不然自己會被自己的舊連線擋住
      for (const [name, value] of [['idle', 10], ['interval', 5], ['count', 3]]) await client.query(`SET tcp_keepalives_${name} = ${value}`).catch(() => {});
      // 上次的連線在資料庫那邊可能還沒結束（中間的防火牆或負載平衡只切了一邊），先請資料庫關掉它
      if (session) await client.query('SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz', session).catch(() => {});
      const { rows: [{ ok }] } = await client.query(`SELECT pg_try_advisory_lock${exclusive ? '' : '_shared'}($1, hashtext($2)) AS ok`, [LOCK, schema]);
      if (!ok) throw Object.assign(new Error(exclusive ? '還有其他伺服器在用這個資料庫' : '另一個伺服器正在獨占這個資料庫'), { code: 'SERVER_LOCKED' });
      const { rows: [{ n }] } = await client.query(`SELECT COUNT(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND classid::bigint = $1 AND objid::bigint = hashtext($2)::bigint & 4294967295`, [LOCK, schema]);
      const { rows: [own] } = await client.query('SELECT pid, backend_start::text AS started FROM pg_stat_activity WHERE pid = pg_backend_pid()');
      session = [own.pid, own.started];
      const apply = await prepare();
      if (!alive) throw new Error('鎖的連線中斷');
      others = Number(n);
      held = client;
      apply();
      listen();
    } catch (error) {
      alive = false;
      await client.end().catch(() => {});
      throw error;
    }
  }

  let retrying = false;
  async function retry() {
    if (retrying) return;
    retrying = true;
    let told = '';
    while (!closed && !held) {
      await new Promise(done => setTimeout(done, RETRY_MS));
      if (closed) break;
      try { await take(); }
      catch (error) {
        if (error.code === 'SERVER_LOCKED' && !exclusive) { onRefused(error); break; }
        if (error.message !== told) console.error(`資料庫的伺服器鎖還沒拿回來，會繼續重試：${told = error.message}`);
      }
    }
    retrying = false;
  }

  await take();
  return {
    others,
    /** work 核對資料並回傳「生效」的函式。現在跑一次，以後每次拿回鎖都會再跑；核對途中鎖沒了就不生效 */
    async whenHeld(work) {
      prepare = work;
      const client = held, apply = await work();
      if (!client || held !== client) throw new Error('鎖的連線中斷');
      apply();
    },
    async close() {
      closed = true;
      await held?.end().catch(() => {});
    },
  };
}
