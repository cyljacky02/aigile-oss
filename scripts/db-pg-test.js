// 業務程式用的資料庫介面（src/node/db-pg.ts 的 get／all／run／batch）在真的 Postgres 上的行為
// 用法：node scripts/db-pg-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { assertTestPgUrl, connectDb, connectPg, openPgDb, pgTarget } from '../src/node/db-pg.ts';
import { openTestDb, TEST_PG_URL } from './test-db.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-dbpg-'));
const db = await openTestDb(path.join(dir, 'switch.db'), { legacyProjects: false });
try {
  // 名字不分大小寫：查得到；資料庫層允許同名（同專案不可同名由應用層擋）
  const add = (id, name) => db.run("INSERT INTO participants (id, kind, name, code, token, created_at, updated_at) VALUES (?, 'human', ?, ?, ?, 't', 't')", id, name, 'code-' + id, 'h:' + id);
  assert.deepEqual(await add('p1', 'Amy'), { changes: 1 });
  assert.equal((await db.get('SELECT id FROM participants WHERE name = ?', 'AMY'))?.id, 'p1', '名字查詢不分大小寫');
  await add('p2', 'amy');
  assert.equal((await db.all('SELECT id FROM participants WHERE name = ?', 'amy')).length, 2);
  assert.equal(await db.get("SELECT id FROM participants WHERE id = 'P1'"), null, '編號要分大小寫；查不到回 null');
  // 讀出來的型別：COUNT → Number、BYTEA → Uint8Array、* 不帶 rowid
  assert.equal(typeof (await db.get('SELECT COUNT(*) AS n FROM participants')).n, 'number');
  await db.run("INSERT INTO avatars (participant_id, mime, data, updated_at) VALUES (?, 'image/png', ?, 't')", 'p1', new Uint8Array([1, 2, 3]));
  const avatar = await db.get('SELECT * FROM avatars WHERE participant_id = ?', 'p1');
  assert.ok(avatar.data instanceof Uint8Array && [...avatar.data].join() === '1,2,3', '讀回 Uint8Array');
  assert.ok(!('rowid' in avatar), '* 不帶內部流水號');
  // 字串和註解裡的 ? 不是參數
  assert.deepEqual(await db.get("SELECT '?' AS a, 'it''s ?' AS b, CAST(? AS TEXT) AS c -- 註解 ?\n, CAST(? AS BIGINT) AS d", 'x', 2), { a: '?', b: "it's ?", c: 'x', d: 2 });
  assert.deepEqual((await db.all('SELECT id FROM participants WHERE id = ANY(?) ORDER BY id', ['p1', 'p2', 'p3'])).map(row => row.id), ['p1', 'p2']);
  // 交易：一句失敗整批回復
  const setting = value => ["INSERT INTO app_settings (key, value) VALUES ('k1', ?)", [value]];
  await assert.rejects(db.batch([setting('a'), setting('b')]));
  assert.equal(await db.get("SELECT * FROM app_settings WHERE key = 'k1'"), null, '整批回復');
  assert.deepEqual(await db.batch([setting('a'), ["UPDATE app_settings SET value = 'c' WHERE key = 'k1' RETURNING value", []]], { rows: true }), [[], [{ value: 'c' }]]);
  // 明寫流水號之後，自動編號接在後面
  const message = (seq, id) => db.run(`INSERT INTO messages (${seq ? 'seq, ' : ''}id, author_id, text, created_at) VALUES (${seq ? '?, ' : ''}?, 'p1', 'x', 't')`, ...(seq ? [seq] : []), id);
  await message(500, 'm1');
  await db.syncIds();
  await message(null, 'm2');
  assert.equal((await db.get("SELECT seq FROM messages WHERE id = 'm2'")).seq, 501);

  // 資料庫在一批寫到一半時切斷連線（重開、換主機）：這一批失敗、整批回復，程式繼續跑，下一次用新的連線
  const admin = await connectPg(TEST_PG_URL);
  try {
    const cut = assert.rejects(db.batch([["INSERT INTO app_settings (key, value) VALUES ('cut', '1')", []], ["SELECT pg_sleep(5) AS 斷線", []]]), /terminat/i);
    for (let i = 0, done = 0; i < 100 && !done; i++) {
      await wait(30);
      done = (await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(5) AS 斷線%' AND pid <> pg_backend_pid()")).rowCount;
    }
    await cut;
    await wait(100); // 斷線的 error 事件比查詢失敗晚到
    assert.equal(await db.get("SELECT * FROM app_settings WHERE key = 'cut'"), null);
    assert.deepEqual(await db.batch([setting('again').map((part, i) => (i ? ['again'] : part.replace('k1', 'k2')))]), [1]);
    // 閒置的連線被切斷：記一行，程式繼續跑
    const { pid } = await db.get('SELECT pg_backend_pid() AS pid'), log = console.error, lines = [];
    console.error = line => lines.push(line);
    try {
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
      for (let i = 0; i < 100 && !lines.length; i++) await wait(20);
    } finally { console.error = log; }
    assert.match(lines[0] ?? '', /^Postgres 連線中斷（[^@]*）：/);
    assert.deepEqual(await db.get('SELECT 1 AS x'), { x: 1 });
  } finally { await admin.end(); }

  // schema 名稱會寫進 SQL，只准英文字母、數字、底線
  for (const schema of ['a"; DROP SCHEMA public; --', '1a', 'a-b', 'x'.repeat(64)]) {
    assert.throws(() => connectDb(TEST_PG_URL, { schema }), /DATABASE_SCHEMA/);
    await assert.rejects(openPgDb('postgres://127.0.0.1:1/none', { schema }), /DATABASE_SCHEMA/, '連線前就檢查');
  }

  // 連哪裡：DATABASE_URL 優先；測試網址只准本機；都沒設就說清楚
  assert.deepEqual(pgTarget({ DATABASE_URL: 'postgres://u@db/x', DATABASE_SCHEMA: 's', AIGILE_TEST_PG_URL: 'postgres://localhost/y' }, dir), { url: 'postgres://u@db/x', schema: 's', test: false });
  assert.throws(() => pgTarget({ DATABASE_URL: 'mysql://u@db/x' }, dir), /postgres:\/\//);
  assert.throws(() => pgTarget({}, dir), /DATABASE_URL/);
  assert.throws(() => assertTestPgUrl('postgres://u:p@db.example.com/prod'), /只准連本機/);
  console.log('db-pg-test：全部通過');
} finally {
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
