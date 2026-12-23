// 搬家工具（scripts/sqlite-to-pg.js、d1-to-pg.js）：1.0～2.1.0 的 SQLite 站整份搬到 Postgres
// 1. 參數：--from、--to（或 DATABASE_URL）、--schema；目標不是 postgres:// 就停
// 2. 有成員、訊息、卡片、頭像、次工作區的站搬完：每張表筆數和內容一樣、順序一樣、流水號接得下去；來源檔案一個位元組都沒變；
//    伺服器打開看得到原本的資料，原本的登入照樣能用，管理員救援也能用
// 3. 專案有對外連線：搬卡片不是新事件，不排投遞；搬完之後的新卡照常排
// 4. NUL 字元拿掉、整數欄位的小數四捨五入；少了專案文件的檔案會說
// 5. 1.0 的站（還有沒寫回主檔的 -wal）在複本上升級後搬
// 6. 目標已經有資料就停；搬到一半失敗、外鍵指到不存在的列：說清楚，目標保持空的，修好再搬一次就會過
// 7. D1 匯出檔：平台版多的表、欄位要明講 --skip 才搬
// 用法：node scripts/sqlite-to-pg-test.js
import './test-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/core.js';
import { openPgDb, testSchemaFor } from '../src/db-pg.js';
import { d1ToPg } from './d1-to-pg.js';
import { migrateSqlite } from './legacy-sqlite/upgrade.mjs';
import { migrate, parseArgs } from './sqlite-to-pg.js';
import { openTestDb, tableNames, TEST_PG_URL as PG_URL } from './test-db.js';

// ---------- 1. 參數 ----------
assert.deepEqual(parseArgs(['--from', 'a.db', '--to', 'postgres://u@h/d', '--schema', 's1']), { from: path.resolve('a.db'), to: 'postgres://u@h/d', schema: 's1' });
assert.equal(parseArgs(['--from', 'a.db'], { DATABASE_URL: 'postgresql://x@y/z' }).to, 'postgresql://x@y/z', '沒給 --to 用 DATABASE_URL');
assert.throws(() => parseArgs(['--to', 'postgres://u@h/d']), /--from/);
assert.throws(() => parseArgs(['--from', 'a.db']), /--to/);
assert.throws(() => parseArgs(['--from', 'a.db', '--to', 'mysql://u@h/d']), /postgres/);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-s2pg-'));
const file = path.join(tmp, 'site', 'switch.db');
fs.mkdirSync(path.dirname(file));
const schemaOf = name => testSchemaFor(path.join(tmp, name));
const target = (name, options = {}) => openPgDb(PG_URL, { legacyProjects: false, schema: schemaOf(name), max: 2, ...options });
/** 資料夾裡每個檔案的雜湊。SQLite 讀 WAL 模式的檔案會留下空的 -wal 和 -shm，沒有資料，不算 */
const digest = dir => Object.fromEntries(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name))])
  .filter(([name, data]) => data.length && !name.endsWith('-shm')).map(([name, data]) => [name, createHash('sha256').update(data).digest('hex')]));
/** 搬家，並確認來源沒變。回傳 { counts, log } */
async function move(from, name, options = {}) {
  const before = digest(path.dirname(from)), log = [];
  try { return { counts: await migrate({ from, to: PG_URL, schema: schemaOf(name), log: line => log.push(line), ...options }), log }; }
  finally { assert.deepEqual(digest(path.dirname(from)), before, '來源檔案不能變'); }
}
/** 改一份來源的複本 */
function variant(name, change) {
  const copy = path.join(tmp, name, 'switch.db');
  fs.mkdirSync(path.dirname(copy));
  fs.copyFileSync(file, copy);
  const db = new DatabaseSync(copy, { enableForeignKeyConstraints: false });
  try { change(db); } finally { db.close(); }
  return copy;
}

// ---------- 2. 做一個有資料的站：走 API，跟真的使用一樣；再把每張表照順序抄進 2.1.0 的 SQLite 結構 ----------
const site = await openTestDb(path.join(tmp, 'origin', 'switch.db'));
const handle = createApp({ db: site, docText: '# doc', config: { defaultAdmin: '0' } });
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
await site.run("UPDATE workspaces SET name = '原本的工作區', recovery_days = 60, revision = 3 WHERE id = 'default'");
await site.run("INSERT INTO avatars (participant_id, mime, data, updated_at) VALUES (?, 'image/png', ?, 't')", boss.participant.participantId, new Uint8Array([137, 80, 78, 71, 0, 255]));
// 子卡比母卡早建、卡片關聯（表名排在 cards 前面）：照表名順序搬時外鍵會擋
const parent = (await call(boss.token, '/api/cards', 'POST', { requestId: 'c2', project: '預設專案', title: '後建的母卡' })).body;
assert.ok(parent.cardId, '建母卡：' + JSON.stringify(parent));
const [childSeq, parentSeq] = (await site.all('SELECT seq FROM cards ORDER BY seq')).map(r => r.seq);
await site.run('UPDATE cards SET parent_seq = ? WHERE seq = ?', parentSeq, childSeq);
await site.run("INSERT INTO card_links (from_seq, to_seq, kind, created_by, created_at) VALUES (?, ?, 'related', ?, 't')", childSeq, parentSeq, boss.participant.participantId);
const lite = new DatabaseSync(file, { enableForeignKeyConstraints: false });
lite.exec('PRAGMA journal_mode = WAL'); // 跟 2.1.0 的伺服器一樣
migrateSqlite(lite);
for (const { name: table } of lite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'").all()) {
  const columns = lite.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name);
  lite.exec(`DELETE FROM ${table}`);
  const insert = lite.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
  for (const row of await site.all(`SELECT ${columns.join(', ')} FROM ${table} ORDER BY rowid`)) insert.run(...columns.map(c => row[c]));
}
await site.close();
// 最後一則訊息寫了又刪：它的序號大家的游標可能已經讀過，搬完不能重發同一號
const bossId = boss.participant.participantId;
lite.prepare("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_gone', ?, '會刪掉', 't')").run(bossId);
const goneSeq = lite.prepare("SELECT seq FROM messages WHERE id = 'msg_gone'").get().seq;
lite.exec("DELETE FROM messages WHERE id = 'msg_gone'");
// 通知的順序是 rowid，跟編號、時間都不同
for (const [rowid, id] of [[901, 'ntf_c'], [902, 'ntf_a'], [903, 'ntf_b']]) lite.prepare("INSERT INTO notifications (rowid, id, recipient_id, message_id, reasons, created_at) VALUES (?, ?, 'p_order', ?, '[]', 't')").run(rowid, id, 'm_' + id);
// 專案有對外連線，訂閱「開卡」
const outgoing = JSON.stringify({ on: true, conns: [{ id: 'conn1', name: '外部系統', kind: 'notify', enabled: true, urlEnc: 'x', subscriptions: ['card.created', 'card.status'], cardTypes: [] }] });
lite.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('flowExt:預設專案', outgoing);
// SQLite 收得下、Postgres 收不下的值
lite.prepare("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_nul', ?, ?, 't')").run(bossId, '前\0後\0');
lite.prepare('UPDATE participants SET last_seen_at = 1234.6 WHERE id = ?').run(ai.participantId);
// 兩份專案文件：一份的檔案在，一份不見了
const addDoc = lite.prepare("INSERT INTO docs (id, project, name, ext, mime, size, sha256, uploader_id, created_at, updated_at) VALUES (?, '預設專案', ?, 'txt', 'text/plain', 3, 'x', ?, 't', 't')");
addDoc.run('doc_here', '還在的檔.txt', bossId);
addDoc.run('doc_lost', '不見的檔.txt', bossId);
fs.mkdirSync(path.join(tmp, 'files', 'docs'), { recursive: true });
fs.writeFileSync(path.join(tmp, 'files', 'docs', 'doc_here'), 'abc');
lite.close();
assert.deepEqual(fs.readdirSync(path.dirname(file)), ['switch.db'], '正常關掉的站只有一個檔案');

try {
  // 實際搬
  const { counts, log } = await move(file, 'target', { files: path.join(tmp, 'files') });
  const src = new DatabaseSync(file, { readOnly: true });
  const db = await target('target');
  try {
    assert.ok(counts.length > 60, '每張表都搬：' + counts.length);
    assert.deepEqual(counts.map(c => c.table).sort(), (await tableNames(db)).filter(t => t !== 'schema_migrations').sort());
    for (const { table, rows } of counts) {
      assert.equal(rows, src.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, `${table} 筆數一樣`);
      assert.equal((await db.get(`SELECT COUNT(*) AS n FROM ${table}`)).n, rows, `${table} 都在`);
    }
    assert.ok(log.some(line => line.trim().startsWith('完成：') && /逐欄比對一致/.test(line)), log.join('\n'));
    assert.ok(!log.some(line => /複本已升級/.test(line)), '2.1.0 的站不用升級');
    const same = async (sql, message) => assert.deepEqual(await db.all(sql), src.prepare(sql).all().map(row => ({ ...row })), message);
    await same("SELECT seq, id, text FROM messages WHERE id <> 'msg_nul' ORDER BY seq", '訊息內容與序號一樣');
    await same('SELECT * FROM workspaces ORDER BY id', '主、次工作區及其設定原樣搬過去');
    await same("SELECT value FROM app_settings WHERE key = 'isolation_since'", '設定用來源的');
    await same('SELECT id FROM notifications ORDER BY rowid', '通知的順序一樣');
    assert.deepEqual((await db.all("SELECT id FROM notifications WHERE recipient_id = 'p_order' ORDER BY rowid DESC")).map(row => row.id), ['ntf_b', 'ntf_a', 'ntf_c']);
    assert.deepEqual([...(await db.get('SELECT data FROM avatars WHERE participant_id = ?', bossId)).data], [137, 80, 78, 71, 0, 255], '圖片原樣搬過去');
    const person = await db.get('SELECT name, token FROM participants WHERE id = ?', bossId);
    assert.deepEqual(person, { name: '林志明', token: src.prepare('SELECT token FROM participants WHERE id = ?').get(bossId).token }, '登入碼雜湊一樣（原本的登入照樣能用）');
    assert.equal((await db.get('SELECT parent_seq FROM cards WHERE seq = ?', childSeq)).parent_seq, parentSeq, '子母關係還在');
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM card_links')).n, 1);
    assert.equal((await db.get("SELECT COUNT(*) AS n FROM pg_constraint WHERE contype = 'f' AND condeferrable AND connamespace = current_schema()::regnamespace")).n, 0, '搬完外鍵改回立即檢查');
    assert.ok((await db.get('SELECT COUNT(*) AS n FROM pg_stats WHERE schemaname = current_schema() AND tablename = ?', 'messages')).n > 0, '搬完就有統計資訊');

    // ---------- 4. 收不下的值、少了的檔案 ----------
    assert.equal((await db.get("SELECT text FROM messages WHERE id = 'msg_nul'")).text, '前後', 'NUL 字元拿掉');
    assert.equal((await db.get('SELECT last_seen_at FROM participants WHERE id = ?', ai.participantId)).last_seen_at, 1235, '小數四捨五入');
    assert.deepEqual(log.filter(line => line.startsWith('⚠')).map(line => /^⚠ (\d+) 份專案文件.*「(.+)」（docs\/(\w+)）/.exec(line)?.slice(1)), [['1', '不見的檔.txt', 'doc_lost']], '只說不見的那一份');

    // ---------- 3. 對外連線 ----------
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM flow_deliveries')).n, 0, '搬過來的卡片不排投遞');
    await db.run("INSERT INTO cards (uid, title, project, created_by, created_at, updated_at) VALUES ('after', '搬家後的卡', '預設專案', 'x', 't', 't')");
    assert.deepEqual(await db.all('SELECT event, conn_id FROM flow_deliveries'), [{ event: 'card.created', conn_id: 'conn1' }], '搬完之後的新卡照常排');

    // 流水號從用過的最高號之後接，不重用刪掉的號
    const last = src.prepare('SELECT MAX(seq) AS n FROM messages').get().n;
    assert.equal(last, goneSeq + 1); // msg_nul 接在刪掉的那則後面
    await db.run("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_after', ?, '搬家後', 't')", bossId);
    assert.equal((await db.get("SELECT seq FROM messages WHERE id = 'msg_after'")).seq, last + 1);
  } finally { await db.close(); src.close(); }
  // 刪掉的正好是最後一則：號碼也不重用
  {
    const { log: lines } = await move(variant('gone', d => d.exec("DELETE FROM messages WHERE id = 'msg_nul'")), 'gone');
    assert.ok(lines.length);
    const gone = await target('gone');
    try {
      await gone.run("INSERT INTO messages (id, author_id, text, created_at) VALUES ('msg_after', ?, '搬家後', 't')", bossId);
      assert.equal((await gone.get("SELECT seq FROM messages WHERE id = 'msg_after'")).seq, goneSeq + 2);
    } finally { await gone.close(); }
  }

  // 搬過去的資料用伺服器打開：原本的登入碼照樣能用、看得到原本的卡
  {
    const db2 = await target('target');
    try {
      const h2 = createApp({ db: db2, docText: '# doc', config: { defaultAdmin: '0' } });
      const r = await h2(new Request('http://x/api/cards/' + encodeURIComponent(card.cardId), { headers: { Authorization: 'Bearer ' + boss.token } }));
      const body = await r.json();
      assert.equal(r.status, 200, JSON.stringify(body));
      assert.equal(body.title, '搬家測試卡', '看得到原本的卡');
    } finally { await db2.close(); }
  }

  // 管理員救援：寫得進救援連結與通知
  {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./admin-rescue.js', import.meta.url)), '--base', 'https://example.test'],
      { encoding: 'utf8', env: { ...process.env, DATABASE_URL: PG_URL, DATABASE_SCHEMA: schemaOf('target') } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /https:\/\/example\.test\/rescue\/[\w-]{43}/);
    const check = await target('target');
    try {
      assert.equal((await check.get('SELECT COUNT(*) AS n FROM rescue_links WHERE participant_id = ?', bossId)).n, 1);
      assert.equal((await check.get("SELECT COUNT(*) AS n FROM account_notices WHERE kind = 'rescue_link'")).n, 1);
    } finally { await check.close(); }
  }

  // ---------- 5. 1.0 的站：真的 1.0.0 會記下 001；伺服器沒正常關掉，最後的資料還在 -wal ----------
  {
    const running = path.join(tmp, 'v1-running.db'), old = path.join(tmp, 'v1', 'switch.db');
    const v1 = new DatabaseSync(running);
    v1.exec('PRAGMA journal_mode = WAL');
    v1.exec(fs.readFileSync(new URL('./fixtures/schema-v1.0.0.sql', import.meta.url), 'utf8'));
    v1.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES ('001_admin_flag.sql', 't')");
    v1.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    v1.exec(`INSERT INTO projects (id, name, created_at) VALUES ('預設專案', '預設專案', 't');
      INSERT INTO participants (id, kind, name, code, token, is_admin, projects, created_at, updated_at) VALUES ('p_v1', 'human', '一點零的人', 'V1', 'h:v1', 1, '預設專案', 't', 't');
      INSERT INTO messages (id, author_id, text, created_at) VALUES ('m_v1', 'p_v1', '1.0 的訊息', 't')`);
    fs.mkdirSync(path.dirname(old));
    for (const suffix of ['', '-wal']) fs.copyFileSync(running + suffix, old + suffix);
    v1.close();
    const { log: lines } = await move(old, 'v1');
    assert.match(lines[0], /來源的複本已升級到 2\.1\.0（50 個升級檔）。原本的檔案沒有改/);
    const upgraded = await target('v1');
    try {
      assert.deepEqual(await upgraded.get("SELECT name, is_admin, platform_role, workspace_id, wake_count FROM participants WHERE id = 'p_v1'"), { name: '一點零的人', is_admin: 1, platform_role: 'admin', workspace_id: 'default', wake_count: 0 });
      assert.deepEqual(await upgraded.all('SELECT id, text, workspace_id FROM messages'), [{ id: 'm_v1', text: '1.0 的訊息', workspace_id: 'default' }]);
    } finally { await upgraded.close(); }
    const unopened = variant('v1-again', d => d.exec("DELETE FROM schema_migrations WHERE name = '002_wake_counts.sql'"));
    await assert.rejects(move(unopened, 'unopened'), /來源升級到 2\.1\.0 失敗：002_wake_counts\.sql/, '紀錄跟結構對不上：說是哪一個升級');
    await assert.rejects(move(variant('future', d => d.exec("INSERT INTO schema_migrations VALUES ('900_future.sql', 't')")), 'future'), /900_future\.sql/, '不是正式版本的資料庫');
  }

  // ---------- 6. 停下來的情況 ----------
  await assert.rejects(move(file, 'target'), /目標不是空的/);
  {
    const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./sqlite-to-pg.js', import.meta.url)), '--from', file], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: PG_URL, DATABASE_SCHEMA: schemaOf('target') } });
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /^\n搬家停止：目標不是空的：participants 已經有 \d+ 筆/, '指令也一樣，不印程式內部的錯誤');
    const configured = await target('configured');
    try {
      await configured.run("UPDATE workspaces SET recovery_days = 17 WHERE id = 'default'");
      await assert.rejects(move(file, 'configured'), /已有工作區設定/);
      assert.equal((await configured.get("SELECT recovery_days FROM workspaces WHERE id = 'default'")).recovery_days, 17);
    } finally { await configured.close(); }
  }
  // 搬到一半失敗：participants 排在 cards、messages 後面，前面的表已經搬了；外鍵是全部搬完才檢查
  for (const [name, change, message] of [
    ['broken', d => d.exec("UPDATE participants SET last_seen_at = 'not a number'"), /搬 participants 失敗（第 1～\d+ 筆附近）：.*not a number/],
    ['dangling', d => d.exec('UPDATE card_links SET to_seq = 99999'), /來源的資料指到不存在的列：.*card_links.*99999/],
  ]) {
    await assert.rejects(move(variant(name, change), name), message, name);
    const empty = await target(name);
    try {
      for (const table of await tableNames(empty)) {
        const { n } = await empty.get(`SELECT COUNT(*) AS n FROM ${table}`);
        if (!['schema_migrations', 'workspaces', 'app_settings'].includes(table)) assert.equal(n, 0, `${name}：${table} 要是空的`);
      }
      assert.deepEqual(await empty.all('SELECT id, name FROM workspaces'), [{ id: 'default', name: '' }]);
      assert.deepEqual((await empty.all('SELECT key FROM app_settings')).map(row => row.key), ['isolation_since']);
      assert.equal((await empty.get("SELECT COUNT(*) AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT tgisinternal AND tgenabled <> 'O' AND c.relnamespace = current_schema()::regnamespace")).n, 0, '觸發器還是開著');
    } finally { await empty.close(); }
    const again = await move(file, name);
    assert.deepEqual(again.counts, (await move(file, name + '-reference')).counts, `${name}：修好再搬一次就會過`);
  }

  // ---------- 7. D1 匯出檔：用 SQLite 的內容做一份同格式的 SQL，再加平台版才有的表與欄位 ----------
  {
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
    const schema = schemaOf('d1');
    await assert.rejects(d1ToPg({ from: dump, to: PG_URL, schema, skip: ['participants.env'], log: () => {} }), /沒有 wishes 表/);
    await assert.rejects(d1ToPg({ from: dump, to: PG_URL, schema, skip: ['wishes'], log: () => {} }), /少了欄位：env/);
    const logs = [];
    await d1ToPg({ from: dump, to: PG_URL, schema, skip: ['wishes', 'participants.env'], log: l => logs.push(l) });
    assert.ok(logs.some(l => l.includes('略過 wishes（1 筆')), logs.join('\n'));
    assert.ok(logs.some(l => new RegExp(`完成：${counts.length} 張表、共 ${counts.reduce((n, c) => n + c.rows, 0)} 筆，逐欄比對一致`).test(l)), logs.join('\n'));
    assert.ok(logs.some(l => l.includes('略過欄位 participants.env')), logs.join('\n'));
  }
  console.log('sqlite-to-pg-test：全部通過');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
