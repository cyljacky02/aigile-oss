// 還原鎖（restore-write-guard.js）和次工作區保護（workspace-write-node.js）共用：讓每一種寫入都經過同一個 batch。
// 用 RETURNING 拿回資料的寫入走的是 get／all，看 SQL 就認得出來，呼叫的地方不用另外處理。
const RETURNING = /\bRETURNING\b/i;
export const returnsRows = sql => RETURNING.test(sql);
const READ = /^\s*(?:SELECT|WITH)\b(?![\s\S]*\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b)/i;
/** 認不出來的都當成寫入 */
export const onlyReads = sql => READ.test(sql.text ?? sql);

/** batch(statements, options) 是加了檢查的版本；一般的讀取照舊直接走 db */
export const guardedWrites = (db, batch) => ({
  batch,
  async query(config, values = []) { return onlyReads(config) ? db.query(config, values) : (await batch([[config, values]], { raw: true }))[0]; },
  async run(sql, ...args) { return { changes: Number((await batch([[sql, args]]))[0]) }; },
  async all(sql, ...args) { return returnsRows(sql) ? (await batch([[sql, args]], { rows: true }))[0] : db.all(sql, ...args); },
  async get(sql, ...args) { return returnsRows(sql) ? (await batch([[sql, args]], { rows: true }))[0][0] ?? null : db.get(sql, ...args); },
});
