// Postgres 查詢轉接（Node 的 db-pg.js 與 Worker 的 db-pg-hyperdrive.js 共用）：不讀檔，兩邊都能打包。
import { queryToPg } from './sql-pg.js';

// Postgres 回傳的型別換成跟 node:sqlite 一樣：bigint／numeric → Number、boolean → 1／0、bytea → Uint8Array
export function typesFor(pg) {
  const num = v => (v === null ? null : Number(v));
  return {
    getTypeParser(oid, format) {
      if (oid === 20 || oid === 1700) return num;
      if (oid === 16) return v => (v === 't' ? 1 : 0);
      const base = pg.types.getTypeParser(oid, format);
      if (oid === 17) return v => { const b = base(v); return new Uint8Array(b.buffer, b.byteOffset, b.byteLength); };
      return base;
    },
  };
}

// 轉好的 SQL 放快取（業務程式的 SQL 幾乎都是固定字串）
const cache = new Map();
function translate(sql) {
  let t = cache.get(sql);
  if (!t) {
    if (cache.size > 5000) cache.clear();
    t = queryToPg(sql);
    cache.set(sql, t);
  }
  return t;
}
function toQuery(sql, args) {
  const t = translate(sql);
  const values = args.map((v, i) => {
    if (t.arrays.includes(i)) return typeof v === 'string' ? JSON.parse(v) : v; // json_each(?) 收的是 JSON 字串
    if (typeof v === 'number' && !Number.isInteger(v) && Number.isFinite(v)) return Math.round(v); // 資料表沒有小數欄位（都是毫秒、次數）；SQLite 會默默存成小數，Postgres 的 BIGINT 不收
    return v === undefined ? null : v;
  });
  return { text: t.text, values };
}
const clean = rows => { for (const r of rows) if ('rowid' in r) delete r.rowid; return rows; }; // 隱藏的流水號不外露（SQLite 的 * 也不含 rowid）

// 包成跟 db-node.js 一樣的非同步介面（get／all／run／batch）。pool 只要有 query、connect、end
export function pgAdapter(pool) {
  const q = (client, sql, args) => client.query(toQuery(sql, args));
  const check = sql => globalThis[Symbol.for('aigile.sqlCheck')]?.(sql); // 只有測試會裝檢查器
  return {
    kind: 'postgres',
    async get(sql, ...args) { check(sql); return clean((await q(pool, sql, args)).rows)[0] ?? null; },
    async all(sql, ...args) { check(sql); return clean((await q(pool, sql, args)).rows); },
    async run(sql, ...args) { check(sql); return { changes: (await q(pool, sql, args)).rowCount ?? 0 }; },
    async batch(stmts, { restoreLock, rows = false } = {}) { // rows：回傳每句 RETURNING 的資料列，不回改了幾列
      for (const [sql] of stmts) check(sql);
      const c = await pool.connect();
      try {
        await c.query(restoreLock ? 'BEGIN ISOLATION LEVEL READ COMMITTED' : 'BEGIN');
        if (restoreLock === 'shared') await c.query('SELECT pg_advisory_xact_lock_shared(764138, hashtext(current_schema()))');
        if (restoreLock === 'exclusive') await c.query('SELECT pg_advisory_xact_lock(764138, hashtext(current_schema()))');
        const results = [];
        for (const [sql, args] of stmts) {
          const result = await q(c, sql, args);
          results.push(rows ? clean(result.rows) : result.rowCount);
        }
        await c.query('COMMIT');
        return results;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    },
    // 自動編號（IDENTITY）接到目前最大號之後：備份匯入、搬家這種明寫流水號的寫入完要呼叫（SQLite 會自己接）
    async syncIds() {
      const cols = (await pool.query("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND is_identity = 'YES' AND identity_generation = 'BY DEFAULT'")).rows;
      for (const { t, c } of cols) await pool.query(`SELECT setval(pg_get_serial_sequence(quote_ident(current_schema()) || '.' || quote_ident($1), $2), COALESCE((SELECT MAX("${c}") FROM "${t}"), 0) + 1, false)`, [t, c]);
    },
    close() { return pool.end(); },
  };
}
