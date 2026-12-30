// 還原鎖（restore-write-guard.js）和次工作區保護（workspace-write-node.js）共用：讓每一種寫入都經過同一個 batch。
// 用 RETURNING 拿回資料的寫入走的是 get／all，看 SQL 就認得出來，呼叫的地方不用另外處理。
const RETURNING = /\bRETURNING\b/i;
export const returnsRows = sql => RETURNING.test(sql);

/** batch(statements, options) 是加了檢查的版本；一般的讀取照舊直接走 db */
export const guardedWrites = (db, batch) => ({
  batch,
  async run(sql, ...args) { return { changes: Number((await batch([[sql, args]]))[0]) }; },
  async all(sql, ...args) { return returnsRows(sql) ? (await batch([[sql, args]], { rows: true }))[0] : db.all(sql, ...args); },
  async get(sql, ...args) { return returnsRows(sql) ? (await batch([[sql, args]], { rows: true }))[0][0] ?? null : db.get(sql, ...args); },
});
