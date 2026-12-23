// 主機救援：產生一次性管理員登入連結（15 分鐘、用一次就失效）。網頁沒有按鈕、也沒有 API 可以叫，
// 只有拿著主機部署權限的人能跑。只救管理員；其他人忘記密碼請管理員「重設登入」。
// 用法（資料庫設定跟伺服器同一組：有設 DATABASE_URL 就連 Postgres，沒設就開 DATA_DIR 的 SQLite，預設 ./data）：
//   APP_URL=https://你的網址 npm run admin-rescue             連結用對外網址（或加 --base https://你的網址）；Postgres 不做升級
//   npm run admin-rescue -- --local [資料夾] [--base 網址]   連結用 http://localhost:3000
// 每次產生都記在 rescue_links（誰＝主機使用者@主機名稱、何時），並在管理員的收件匣發一則安全通知。
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RESCUE_SCOPE_SQL } from '../src/restore-write-guard.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROD_URL = process.env.APP_URL || ''; // 正式環境的網址：APP_URL 或 --base
const TTL_MS = 15 * 60_000;
const args = process.argv.slice(2);
const local = args.includes('--local');
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const base = (opt('--base') || (local ? 'http://localhost:' + (process.env.PORT || 3000) : PROD_URL)).replace(/\/+$/, '');
if (!base) { console.error('正式環境要給平台網址：APP_URL=https://你的網址 npm run admin-rescue，或加 --base https://你的網址'); process.exit(2); }

const b64url = bytes => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const randId = (prefix, n = 16) => `${prefix}_${Array.from(crypto.getRandomValues(new Uint8Array(n)), b => B62[b % 62]).join('')}`;
const sha256 = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), b => b.toString(16).padStart(2, '0')).join('');
const who = `${os.userInfo().username}@${os.hostname()}`.replace(/[^\w.@-]/g, '_').slice(0, 80);
const ADMIN_SQL = `SELECT id, name, ${RESCUE_SCOPE_SQL} AS scope FROM participants
  WHERE kind = 'human' AND status = 'active' AND workspace_removed_at IS NULL
  AND (NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state') OR id = (
    SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.by') END FROM app_settings WHERE key = 'restore_state'
  )) ORDER BY is_admin DESC, created_at, id LIMIT 1`;
const recordScope = "INSERT INTO app_settings (key, value) VALUES (?, ?)";

const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
const now = Date.now();
const hash = await sha256(token);
const linkId = randId('rsc'), noticeId = randId('ntc');
let admin;
const dataDir = path.resolve(opt('--local') && !opt('--local').startsWith('--') ? opt('--local') : process.env.DATA_DIR || path.join(ROOT, 'data'));
if (process.env.DATABASE_URL ? local : process.env.AIGILE_TEST_PG_URL) { // 跟 server.js 同一組設定
  const { openPgDb, pgTarget } = await import('../src/db-pg.js');
  const pg = pgTarget(process.env, dataDir);
  const db = await openPgDb(pg.url, { legacyProjects: false, schema: pg.schema, max: 1 });
  try {
    admin = await db.get(ADMIN_SQL);
    if (!admin) throw new Error('群組還沒有管理員');
    await db.batch([
      ['INSERT INTO rescue_links (id, token_hash, participant_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)', [linkId, hash, admin.id, who, now, now + TTL_MS]],
      ["INSERT INTO account_notices (id, participant_id, kind, detail, created_at) VALUES (?,?,'rescue_link',?,?)", [noticeId, admin.id, who, now]],
      [recordScope, ['rescue_scope:' + linkId, admin.scope]],
    ]);
  } finally { await db.close(); }
} else if (process.env.DATABASE_URL) { // 只讀寫救援要用的三張表，不跑資料庫升級（用舊版工作樹救援也不動結構）
  const pg = (await import('pg')).default;
  const { typesFor, pgAdapter } = await import('../src/db-pg-core.js');
  const { describeUrl } = await import('../src/db-pg.js');
  const schema = process.env.DATABASE_SCHEMA;
  if (schema && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema)) throw new Error('DATABASE_SCHEMA 只能用英文字母、數字、底線');
  console.log(`資料庫：${describeUrl(process.env.DATABASE_URL)}`);
  const db = pgAdapter(new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, types: typesFor(pg), ...(schema ? { options: `-c search_path="${schema}"` } : {}) }));
  try {
    admin = await db.get(ADMIN_SQL);
    if (!admin) throw new Error('群組還沒有管理員');
    await db.batch([
      ['INSERT INTO rescue_links (id, token_hash, participant_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)', [linkId, hash, admin.id, who, now, now + TTL_MS]],
      ["INSERT INTO account_notices (id, participant_id, kind, detail, created_at) VALUES (?,?,'rescue_link',?,?)", [noticeId, admin.id, who, now]],
      [recordScope, ['rescue_scope:' + linkId, admin.scope]],
    ]);
  } finally { await db.close(); }
} else {
  const { DatabaseSync } = await import('node:sqlite');
  const file = path.join(dataDir, 'switch.db');
  if (!fs.existsSync(file)) throw new Error('找不到資料庫：' + file);
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    admin = db.prepare(ADMIN_SQL).get();
    if (!admin) throw new Error('群組還沒有管理員');
    db.prepare('INSERT INTO rescue_links (id, token_hash, participant_id, created_by, created_at, expires_at) VALUES (?,?,?,?,?,?)').run(linkId, hash, admin.id, who, now, now + TTL_MS);
    db.prepare("INSERT INTO account_notices (id, participant_id, kind, detail, created_at) VALUES (?,?,'rescue_link',?,?)").run(noticeId, admin.id, who, now);
    db.prepare(recordScope).run('rescue_scope:' + linkId, admin.scope);
    db.exec('COMMIT');
  } finally { db.close(); }
}
console.log(`一次性管理員登入連結（15 分鐘有效，用一次就失效）：\n${base}/rescue/${token}\n`);
console.log(`管理員：${admin.name}。已記錄（${who}，${new Date(now).toLocaleString('zh-TW')}），並在管理員的收件匣發安全通知。`);
