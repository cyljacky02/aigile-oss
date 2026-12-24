// card-state.js 的單元測試（不起伺服器），以及攔截檢查本身。
// 用法：node scripts/card-state-test.js
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { appRoots, BYPASS, writesCardState } from './card-state-guard.mjs';
import { edit, insert, moveColumn, transition } from '../src/card-state.js';
import { CARD_STATUSES } from '../src/cards.js';
import { openNodeDb } from '../src/db-node.js';

delete process.env.AIGILE_CARD_STATE_REPORT; // 這支會故意繞過，不記進全套的報告

function table() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE cards (seq INTEGER PRIMARY KEY, uid TEXT UNIQUE, project TEXT, owner_id TEXT, wait_for_id TEXT, status TEXT, status_id INTEGER, board_order INTEGER, done_by TEXT, updated_at TEXT, version INTEGER DEFAULT 0);
    CREATE TABLE card_log (card_seq INTEGER, at TEXT, by_id TEXT, via TEXT, text TEXT);`);
  const run = ([sql, args]) => Number(db.prepare(sql).run(...args).changes);
  const card = seq => ({ ...db.prepare('SELECT * FROM cards WHERE seq = ?').get(seq) });
  return { db, run, card };
}
const reason = { by: 'p_1', via: '系統', text: '原因' };

test('任何狀態都能換到任何狀態，看板欄位清掉、版本加一', () => {
  const t = table();
  for (const [i, from] of CARD_STATUSES.entries()) {
    for (const [j, to] of CARD_STATUSES.entries()) {
      const seq = i * 10 + j + 1;
      t.run(insert({ seq, status: from }));
      t.db.prepare('UPDATE cards SET status_id = 5 WHERE seq = ?').run(seq);
      assert.equal(t.run(transition({ seq }, to, null, { at: 'now' }).update), 1);
      const c = t.card(seq);
      assert.deepEqual([c.status, c.status_id, c.updated_at, c.version], [to, null, 'now', 1]);
    }
  }
});

test('transition 只回傳語句，不自己寫', () => {
  const t = table();
  t.run(insert({ seq: 1, status: '待處理' }));
  const { update, log } = transition({ seq: 1 }, '進行中', reason, { at: 'now' });
  assert.equal(t.card(1).status, '待處理');
  t.run(update);
  t.run(log);
  assert.deepEqual({ ...t.db.prepare('SELECT * FROM card_log').get() }, { card_seq: 1, at: 'now', by_id: 'p_1', via: '系統', text: '原因' });
  assert.equal(transition({ seq: 1 }, '受阻', null, { at: 'now' }).log, null);
});

test('一起改的欄位、算式、條件', () => {
  const t = table();
  t.run(insert({ seq: 1, status: '進行中', owner_id: 'ai', wait_for_id: 'ai' }));
  const options = { at: 'now', set: { owner_id: null }, setSql: [['wait_for_id = CASE WHEN wait_for_id = ? THEN NULL ELSE wait_for_id END', ['ai']]] };
  assert.equal(t.run(transition({ seq: 1 }, '待處理', null, { ...options, where: ['seq = ? AND status = ?', [1, '受阻']] }).update), 0);
  assert.equal(t.run(transition({ seq: 1 }, '待處理', null, options).update), 1);
  const c = t.card(1);
  assert.deepEqual([c.status, c.owner_id, c.wait_for_id], ['待處理', null, null]);
});

test('一次改多張（前面接 CTE）', () => {
  const t = table();
  for (const seq of [1, 2, 3]) t.run(insert({ seq, status: '進行中' }));
  const { update } = transition(null, '已完成', null, { at: 'now', set: { done_by: 'p_1' },
    prefix: ['WITH family(seq) AS (SELECT ? UNION SELECT ?) ', [1, 3]], where: ['seq IN (SELECT seq FROM family)', []] });
  assert.equal(t.run(update), 2);
  assert.deepEqual([1, 2, 3].map(s => t.card(s).status), ['已完成', '進行中', '已完成']);
});

test('edit：版本相符才寫；狀態或專案換了才清看板欄位', () => {
  const t = table();
  t.run(insert({ seq: 1, status: '進行中', project: 'a' }));
  const reset = () => t.db.prepare('UPDATE cards SET status_id = 5 WHERE seq = 1').run();
  reset();
  assert.equal(t.run(edit(t.card(1), { status: '進行中', owner_id: 'x' }, 'now')), 1);
  assert.equal(t.card(1).status_id, 5);
  assert.equal(t.run(edit(t.card(1), { status: '受阻' }, 'now')), 1);
  assert.equal(t.card(1).status_id, null);
  reset();
  t.run(edit(t.card(1), { project: 'b' }, 'now'));
  assert.equal(t.card(1).status_id, null);
  assert.equal(t.run(edit({ ...t.card(1), version: 0 }, { status: '已完成' }, 'now')), 0);
  assert.equal(t.run(edit(t.card(1), {}, 'later')), 1);
});

test('進到新的一欄才換順序（放最上面）；改內容、整欄併過去照舊', () => {
  const t = table(), at = '2026-01-01T00:00:00.001Z', later = 1767225600001000;
  t.run(insert({ seq: 1, status: '待處理', project: 'a', updated_at: '1970-01-01T00:00:01.000Z' }));
  const order = () => t.card(1).board_order;
  assert.equal(order(), 1_000_000);
  t.run(edit(t.card(1), { owner_id: 'x' }, at));
  t.run(moveColumn(7, at, ['seq = ?', [1]], { keepOrder: true }));
  assert.equal(order(), 1_000_000);
  for (const write of [() => moveColumn(8, at, ['seq = ?', [1]]), () => edit(t.card(1), { status: '受阻' }, at),
    () => edit(t.card(1), { project: 'b' }, at), () => transition({ seq: 1 }, '進行中', null, { at }).update]) {
    t.db.exec('UPDATE cards SET board_order = 5');
    t.run(write());
    assert.equal(order(), later);
  }
});

test('moveColumn、insert 的條件與衝突', () => {
  const t = table();
  t.run(insert({ seq: 1, uid: 'u', status: '進行中' }));
  t.run(moveColumn(7, 'now', ['seq = ?', [1]]));
  assert.deepEqual([t.card(1).status, t.card(1).status_id], ['進行中', 7]);
  assert.equal(t.run(insert({ seq: 2, status: '待處理' }, { when: [' WHERE 1 = ?', [0]] })), 0);
  assert.equal(t.run(insert({ seq: 3, uid: 'u', status: '待處理' }, { tail: ' ON CONFLICT DO NOTHING' })), 0);
});

test('認得出哪些 SQL 寫到卡片狀態', () => {
  for (const sql of [
    "UPDATE cards SET status = '已完成' WHERE seq = ?",
    'UPDATE cards SET title = ?, status_id = NULL WHERE seq = ?',
    'WITH f AS (SELECT 1) UPDATE cards SET updated_at = (SELECT at FROM x WHERE y = 1), status = ? WHERE seq = ?',
    'INSERT INTO cards (uid, status) VALUES (?, ?)',
    'INSERT OR IGNORE INTO cards (seq, status_id) VALUES (?, ?)',
  ]) assert.ok(writesCardState(sql), sql);
  for (const sql of [
    'UPDATE cards SET version = version WHERE status = ?',
    'UPDATE cards SET owner_id = ? WHERE seq = ? AND status_id = ?',
    "UPDATE cards SET title = 'status = x' WHERE seq = ?",
    'UPDATE cards SET proj_no = (SELECT n FROM x WHERE status = 1) WHERE uid = ?',
    'UPDATE card_flows SET state = ? WHERE card_seq = ?',
    'UPDATE notifications SET status = ? WHERE id = ?',
    'INSERT INTO cards_archive (status) VALUES (?)',
    'SELECT status FROM cards',
  ]) assert.ok(!writesCardState(sql), sql);
});

test('程式繞過 card-state.js 寫狀態會被擋下，經過它就放行', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aigile-card-state-')));
  const db = openNodeDb(path.join(dir, 'db.sqlite'));
  try {
    // 假裝是伺服器程式的檔案
    const app = path.join(dir, 'app');
    fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, 'rogue.mjs'), "export const run = (db, sql) => db.run(sql);\nexport const batch = (db, sql) => db.batch([[sql, []]]);\n");
    appRoots.push(pathToFileURL(app).href + '/');
    const rogue = await import(pathToFileURL(path.join(app, 'rogue.mjs')).href);
    const sql = "UPDATE cards SET status = '已完成' WHERE seq = -1";
    await assert.rejects(rogue.run(db, sql), new RegExp(BYPASS));
    await assert.rejects(rogue.batch(db, sql), new RegExp(BYPASS));
    const [good, args] = transition({ seq: -1 }, '已完成', null, { at: 'now' }).update;
    await db.run(good, ...args);
    await db.run(sql); // 測試自己準備資料不受限
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
