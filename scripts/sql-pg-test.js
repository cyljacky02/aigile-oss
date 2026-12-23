// SQL 轉譯（純函式）：? → $n（字串裡的不動）、json_each → ANY／ALL（參數改陣列）、FROM json_each → json_array_elements、INSERT OR IGNORE、LIKE、索引提示、PRAGMA、json_extract
// 用法：node scripts/sql-pg-test.js
import assert from 'node:assert/strict';
import { queryToPg } from '../src/sql-pg.js';

assert.deepEqual(queryToPg('SELECT * FROM t WHERE a = ? AND b = ?'), { text: 'SELECT * FROM t WHERE a = $1 AND b = $2', arrays: [] });
assert.equal(queryToPg("SELECT '?' AS q, x FROM t WHERE y = ?").text, "SELECT '?' AS q, x FROM t WHERE y = $1", '字串裡的 ? 不動');
assert.equal(queryToPg("SELECT 1 FROM t WHERE a = ? -- 註解裡的 ?\n AND b = ?").text, "SELECT 1 FROM t WHERE a = $1 -- 註解裡的 ?\n AND b = $2", '註解裡的 ? 不動');
const je = queryToPg('SELECT * FROM t WHERE a = ? AND id IN (SELECT value FROM json_each(?)) AND b NOT IN (SELECT value FROM json_each(?)) LIMIT ?');
assert.equal(je.text, 'SELECT * FROM t WHERE a = $1 AND id = ANY($2) AND b <> ALL($3) LIMIT $4');
assert.deepEqual(je.arrays, [1, 2], 'json_each 的參數位置（從 0 起）');
// 一次插入多列（知識庫抽字）：FROM json_each(?) → json_array_elements，參數照樣是 JSON 字串（不改陣列）
const bulk = queryToPg("INSERT INTO kb_chunks (id, project, idx) SELECT json_extract(value, '$.id'), ?, CAST(json_extract(value, '$.idx') AS INTEGER) FROM json_each(?)");
assert.equal(bulk.text, "INSERT INTO kb_chunks (id, project, idx) SELECT (value::json ->> 'id'), $1, CAST((value::json ->> 'idx') AS BIGINT) FROM json_array_elements($2::json) AS j(value)");
assert.deepEqual(bulk.arrays, [], 'FROM json_each 的參數不轉陣列');
assert.equal(queryToPg('INSERT OR IGNORE INTO t (a) VALUES (?)').text, 'INSERT INTO t (a) VALUES ($1) ON CONFLICT DO NOTHING');
assert.equal(queryToPg('INSERT OR IGNORE INTO t (a) VALUES (?) RETURNING a').text, 'INSERT INTO t (a) VALUES ($1) ON CONFLICT DO NOTHING RETURNING a');
assert.equal(queryToPg("SELECT 1 FROM t WHERE x LIKE ? AND y NOT LIKE 'LIKE%'").text, "SELECT 1 FROM t WHERE x ILIKE $1 AND y NOT ILIKE 'LIKE%'", 'LIKE 不分大小寫，字串裡的不動');
assert.equal(queryToPg('SELECT id FROM m WHERE id = ? AND +author_id = ?').text, 'SELECT id FROM m WHERE id = $1 AND author_id = $2', '索引提示 + 拿掉');
assert.equal(queryToPg('SELECT a + b FROM t').text, 'SELECT a + b FROM t', '一般的加號不動');
assert.equal(queryToPg("SELECT CAST(value AS INTEGER) FROM s").text, 'SELECT CAST(value AS BIGINT) FROM s');
assert.match(queryToPg('PRAGMA table_info(cards)').text, /information_schema\.columns[\s\S]*table_name = 'cards'[\s\S]*column_name <> 'rowid'/);
assert.equal(queryToPg("SELECT json_extract(s.payload, '$.project') FROM s").text, "SELECT (s.payload::json ->> 'project') FROM s");
assert.equal(queryToPg("SELECT instr(files, 'x') FROM s WHERE json_valid(payload)").text, "SELECT strpos(files, 'x') FROM s WHERE pg_input_is_valid(payload, 'json')", 'instr、json_valid');
assert.equal(queryToPg("SELECT 'it''s ?' FROM t WHERE a = ?").text, "SELECT 'it''s ?' FROM t WHERE a = $1", "字串裡的 '' 跳脫");

console.log('sql-pg-test：全部通過');
