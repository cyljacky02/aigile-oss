// Postgres 資料搬遷工具（scripts/sqlite-to-pg.js）：SQLite 資料整份搬到 Postgres
// 1. 參數：--from、--to（或 DATABASE_URL）、--schema；目標不是 postgres:// 就停
// 2. 有 AIGILE_TEST_PG_URL（只准本機）時實際搬：用伺服器 API 做一個有成員、訊息、卡片、頭像（BLOB）的站，
//    搬完逐表筆數一樣、內容一樣、流水號接得下去，用 Postgres 啟動伺服器登入看得到原本的資料
// 3. 目標已經有資料就停（不蓋掉）；來源還沒套這版的升級就停
// 4. 子母卡與卡片關聯搬得過去；最後幾則訊息刪掉過時流水號不重用
// 5. D1 匯出檔（scripts/d1-to-pg.js）：平台版多的表、欄位要明講 --skip 才搬，搬完逐欄一致
// 用法：node scripts/sqlite-to-pg-test.js（AIGILE_TEST_PG_URL=postgres://…@127.0.0.1/… 另外跑實際搬家）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from './sqlite-to-pg.js';
import { openNodeDb } from '../src/db-node.js';
import { createApp } from '../src/core.js';

// 1. 參數
assert.deepEqual(parseArgs(['--from', 'a.db', '--to', 'postgres://u@h/d', '--schema', 's1']), { from: path.resolve('a.db'), to: 'postgres://u@h/d', schema: 's1' });
assert.equal(parseArgs(['--from', 'a.db'], { DATABASE_URL: 'postgresql://x@y/z' }).to, 'postgresql://x@y/z', '沒給 --to 用 DATABASE_URL');
assert.throws(() => parseArgs(['--to', 'postgres://u@h/d']), /--from/);
assert.throws(() => parseArgs(['--from', 'a.db']), /--to/);
assert.throws(() => parseArgs(['--from', 'a.db', '--to', 'mysql://u@h/d']), /postgres/);

const PG_URL = process.env.AIGILE_TEST_PG_URL;
if (!PG_URL) {
  console.log('sqlite-to-pg-test：全部通過（沒設 AIGILE_TEST_PG_URL，略過實際搬家）');
  process.exit(0);
}

const { migrate } = await import('./sqlite-to-pg.js');
const { openPgDb, assertTestPgUrl, testSchemaFor } = await import('../src/db-pg.js');
assertTestPgUrl(PG_URL);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-s2pg-'));
const file = path.join(tmp, 'switch.db');

// 2. 做一個有資料的 SQLite 站（走 API，跟真的使用一樣）
const lite = openNodeDb(file);
const handle = createApp({ db: lite, docText: '# doc', config: { defaultAdmin: '0' } });
const call = async (token, p, method = 'GET', body) => {
  const res = await handle(new Request('http://x' + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined }));
  return { status: res.status, body: await res.json().catch(() => null) };
};
const boss = (await call(null, '/api/join', 'POST', { name: '林志明', role: 'PO' })).body;
assert.ok(boss.token, '加入：' + JSON.stringify(boss));
await call(boss.token, `/api/participants/${boss.participant.participantId}/projects`, 'PUT', { projects: ['預設專案'] });
const ai = (await call(boss.token, '/api/my-ais', 'POST', { projects: ['預設專案'], roleKey: 'PG', role: '程式開發', name: '程式助手', duties: 'x', style: 'x', autonomy: 'x', mustConfirm: 'x', handoff: 'x' })).body;
for (let i = 1; i <= 7; i++) assert.equal((await call(boss.token, '/api/messages', 'POST', { requestId: 'm' + i, project: '預設專案', text: `第 ${i} 則` })).status, 201);
const card = (await call(boss.token, '/api/cards', 'POST', { requestId: 'c1', project: '預設專案', title: '搬家測試卡', ownerId: ai.participantId })).body;
assert.ok(card.cardId, '建卡：' + JSON.stringify(card));
const password = 'sqlite-migration-test-pass';
assert.equal((await call(boss.token, '/api/me/password', 'PUT', { username: 'migration-admin', newPassword: password })).status, 200);
const device = (await call(null, '/api/auth/password', 'POST', { username: 'migration-admin', password })).body.token;
assert.equal((await call(device, '/api/auth/reauth', 'POST', { password })).status, 200);
const secondary = await call(device, '/api/workspaces', 'POST', { name: '次工作區' });
assert.equal(secondary.status, 201);
await lite.run("UPDATE workspaces SET name = '原本的工作區', recovery_days = 60, revision = 3 WHERE id = 'default'");
await lite.run("INSERT INTO avatars (participant_id, mime, data, updated_at) VALUES (?, 'image/png', ?, 't')", boss.participant.participantId, new Uint8Array([137, 80, 78, 71, 0, 255]));
// 子卡比母卡早建、卡片關聯（表名排在 cards 前面）：照表名順序搬時外鍵會擋
const parent = (await call(boss.token, '/api/cards', 'POST', { requestId: 'c2', project: '預設專案', title: '後建的母卡' })).body;
assert.ok(parent.cardId, '建母卡：' + JSON.stringify(parent));
const [childSeq, parentSeq] = (await lite.all('SELECT seq FROM cards ORDER BY seq')).map(r => r.seq);
await lite.run('UPDATE cards SET parent_seq = ? WHERE seq = ?', parentSeq, childSeq);
await lite.run("INSERT INTO card_links (from_seq, to_seq, kind, created_by, created_at) VALUES (?, ?, 'related', ?, 't')", childSeq, parentSeq, boss.participant.participantId);
// 最後一則訊息寫了又刪：它的序號大家的游標可能已經讀過，搬完不能重發同一號
await lite.run("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_gone', ?, '會刪掉', 't')", boss.participant.participantId);
const goneSeq = (await lite.get("SELECT seq FROM messages WHERE id = 'msg_gone'")).seq;
await lite.run("DELETE FROM messages WHERE id = 'msg_gone'");
await lite.close();

// 實際搬
const schema = testSchemaFor(path.join(tmp, 'target'));
const out = [];
const counts = await migrate({ from: file, to: PG_URL, schema, log: l => out.push(l) });
assert.ok(counts.length >= 30, '每張表都搬：' + counts.length);
for (const c of counts) assert.equal(c.to, c.from, `${c.table} 筆數一樣`);
assert.ok(out.some(l => l.trim().startsWith('完成：')), out.join('\n'));

const src = new DatabaseSync(file, { readOnly: true });
const pgdb = await openPgDb(PG_URL, { legacyProjects: false, schema, max: 2 });
try {
  const msgs = src.prepare('SELECT seq, id, text FROM messages ORDER BY seq').all().map(r => ({ ...r }));
  assert.deepEqual(await pgdb.all('SELECT seq, id, text FROM messages ORDER BY seq'), msgs, '訊息內容與順序一樣');
  assert.deepEqual(await pgdb.all('SELECT * FROM workspaces ORDER BY id'),
    src.prepare('SELECT * FROM workspaces ORDER BY id').all().map(row => ({ ...row })), '主、次工作區及其設定原樣搬過去');
  const av = await pgdb.get('SELECT data FROM avatars WHERE participant_id = ?', boss.participant.participantId);
  assert.deepEqual([...av.data], [137, 80, 78, 71, 0, 255], 'BLOB 原樣搬過去');
  const p = await pgdb.get('SELECT name, token FROM participants WHERE id = ?', boss.participant.participantId);
  assert.equal(p.name, '林志明');
  assert.equal(p.token, src.prepare('SELECT token FROM participants WHERE id = ?').get(boss.participant.participantId).token, '登入碼雜湊一樣（原本的登入照樣能用）');
  // 流水號接得下去：新訊息的 seq 比搬過去的大
  const maxSeq = Math.max(...msgs.map(m => m.seq));
  await pgdb.run("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_after', ?, '搬家後', 't')", boss.participant.participantId);
  assert.ok(goneSeq > maxSeq);
  assert.equal((await pgdb.get("SELECT seq FROM messages WHERE id = 'msg_after'")).seq, goneSeq + 1, '流水號從用過的最高號之後接，不重用刪掉的號');
  assert.ok((await pgdb.get('SELECT COUNT(*) AS n FROM pg_stats WHERE schemaname = current_schema() AND tablename = ?', 'messages')).n > 0, '搬完就有統計資訊');
  assert.equal((await pgdb.get('SELECT parent_seq FROM cards WHERE seq = ?', childSeq)).parent_seq, parentSeq, '子母關係還在');
  assert.equal((await pgdb.get('SELECT COUNT(*) AS n FROM card_links')).n, 1);
  assert.equal((await pgdb.get("SELECT COUNT(*) AS n FROM pg_constraint WHERE contype = 'f' AND condeferrable AND connamespace = current_schema()::regnamespace")).n, 0, '搬完外鍵改回立即檢查');
  assert.equal((await pgdb.get("SELECT value FROM app_settings WHERE key = 'isolation_since'")).value, src.prepare("SELECT value FROM app_settings WHERE key = 'isolation_since'").get().value, '設定用來源的');
} finally { await pgdb.close(); src.close(); }

// 搬過去的資料用伺服器（Postgres）打開：原本的登入碼照樣能用、看得到原本的卡
{
  const db2 = await openPgDb(PG_URL, { legacyProjects: false, schema, max: 2 });
  try {
    const h2 = createApp({ db: db2, docText: '# doc', config: { defaultAdmin: '0' } });
    const r = await h2(new Request('http://x/api/cards/' + encodeURIComponent(card.cardId), { headers: { Authorization: 'Bearer ' + boss.token } }));
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.title, '搬家測試卡', '看得到原本的卡');
  } finally { await db2.close(); }
}

// 用 Postgres 時的管理員救援：寫得進救援連結與通知
{
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./admin-rescue.js', import.meta.url)), '--base', 'https://example.test'],
    { encoding: 'utf8', env: { ...process.env, DATABASE_URL: PG_URL, DATABASE_SCHEMA: schema } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /https:\/\/example\.test\/rescue\/[\w-]{43}/);
  const check = await openPgDb(PG_URL, { legacyProjects: false, schema, max: 1 });
  try {
    assert.equal((await check.get('SELECT COUNT(*) AS n FROM rescue_links WHERE participant_id = ?', boss.participant.participantId)).n, 1);
    assert.equal((await check.get("SELECT COUNT(*) AS n FROM account_notices WHERE kind = 'rescue_link'")).n, 1);
  } finally { await check.close(); }
}

// 3. 目標已經有資料：停、不蓋掉
await assert.rejects(migrate({ from: file, to: PG_URL, schema, log: () => {} }), /目標不是空的/);
const configured = testSchemaFor(path.join(tmp, 'configured-workspace'));
const existing = await openPgDb(PG_URL, { legacyProjects: false, schema: configured });
try {
  await existing.run("UPDATE workspaces SET recovery_days = 17 WHERE id = 'default'");
  await assert.rejects(migrate({ from: file, to: PG_URL, schema: configured, log: () => {} }), /已有工作區設定/);
  assert.equal((await existing.get("SELECT recovery_days FROM workspaces WHERE id = 'default'")).recovery_days, 17);
} finally { await existing.close(); }
// 來源還沒套這版的升級：停
const old = path.join(tmp, 'old.db');
fs.copyFileSync(file, old);
{ const d = new DatabaseSync(old); d.exec("DELETE FROM schema_migrations WHERE name = '002_wake_counts.sql'"); d.close(); }
await assert.rejects(migrate({ from: old, to: PG_URL, schema: testSchemaFor(path.join(tmp, 'target2')), log: () => {} }), /還沒套這版的資料庫升級/);

// 5. D1 匯出檔：用 SQLite 的內容做一份同格式的 SQL，再加平台版才有的表與欄位
{
  const { d1ToPg } = await import('./d1-to-pg.js');
  const d = new DatabaseSync(file, { readOnly: true });
  const lines = ['PRAGMA defer_foreign_keys=TRUE;'];
  const objects = d.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type = 'table' DESC").all();
  for (const o of objects.filter(x => x.type === 'table')) {
    lines.push(o.sql + ';');
    const cols = d.prepare(`PRAGMA table_info("${o.name}")`).all().map(c => c.name);
    for (const r of d.prepare(`SELECT ${cols.map(c => `quote("${c}") AS "${c}"`).join(', ')} FROM "${o.name}"`).all()) {
      lines.push(`INSERT INTO "${o.name}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${cols.map(c => r[c]).join(', ')});`);
    }
  }
  lines.push('DELETE FROM sqlite_sequence;');
  for (const r of d.prepare('SELECT name, seq FROM sqlite_sequence').all()) lines.push(`INSERT INTO sqlite_sequence (name, seq) VALUES ('${r.name}', ${r.seq});`);
  for (const o of objects.filter(x => x.type !== 'table')) lines.push(o.sql + ';');
  d.close();
  lines.push('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT);', 'CREATE TABLE wishes (id TEXT);', "INSERT INTO wishes VALUES ('w1');", "ALTER TABLE participants ADD COLUMN env TEXT NOT NULL DEFAULT 'x';");
  const dump = path.join(tmp, 'd1.sql');
  fs.writeFileSync(dump, lines.join('\n'));
  const target = testSchemaFor(path.join(tmp, 'd1-target'));
  await assert.rejects(d1ToPg({ from: dump, to: PG_URL, schema: target, skip: ['participants.env'], log: () => {} }), /沒有 wishes 表/);
  await assert.rejects(d1ToPg({ from: dump, to: PG_URL, schema: target, skip: ['wishes'], log: () => {} }), /少了欄位：env/);
  const logs = [];
  await d1ToPg({ from: dump, to: PG_URL, schema: target, skip: ['wishes', 'participants.env'], log: l => logs.push(l) });
  assert.ok(logs.some(l => l.includes('略過 wishes（1 筆')), logs.join('\n'));
  assert.ok(logs.some(l => /內容比對：\d+ 張表逐欄一致/.test(l)), logs.join('\n'));
}

fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log('sqlite-to-pg-test：全部通過（含實際搬家）');
