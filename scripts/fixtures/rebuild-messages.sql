-- 重建 messages 的範例（以 2.1.0 的結構為準，migration-safety-test 會跑）：把 text 改成有預設值。步驟說明見 CONTRIBUTING.md「資料表變更」
-- 1. 用到這張表的 view 先拿掉，升級後 schema.sql 會建回來
DROP VIEW pending_response_messages;
-- 2. DROP TABLE 會連帶刪掉或擋下參照這張表的資料，先移開
CREATE TABLE keep_notices AS SELECT * FROM human_intro_notices;
DELETE FROM human_intro_notices;
-- 流水號也要記下來，不然最後幾筆刪掉過的站會重複使用編號
CREATE TABLE keep_sequence AS SELECT seq FROM sqlite_sequence WHERE name = 'messages';
-- 3. 建新表、搬資料、換名字。欄位一定要列出來：從舊版升級的站，欄位順序跟 schema.sql 不同
CREATE TABLE messages_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  reply_to TEXT,
  request_id TEXT,
  audience TEXT,
  payload_hash TEXT,
  file_id TEXT,
  reply_from TEXT,
  project TEXT,
  workspace_id TEXT NOT NULL DEFAULT 'default',
  doc_ids TEXT,
  deleted_at TEXT,
  deleted_by TEXT,
  purge_at TEXT,
  clear_id TEXT,
  purged_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (author_id, request_id)
);
INSERT INTO messages_new (
  seq, id, author_id, text, reply_to, request_id, audience, payload_hash, file_id, reply_from, project,
  workspace_id, doc_ids, deleted_at, deleted_by, purge_at, clear_id, purged_at, created_at
) SELECT
  seq, id, author_id, text, reply_to, request_id, audience, payload_hash, file_id, reply_from, project,
  workspace_id, doc_ids, deleted_at, deleted_by, purge_at, clear_id, purged_at, created_at
FROM messages;
DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;
-- 4. 放回來。keep_… 是照原表複製的，欄位順序一定相同，可以用 SELECT *
DELETE FROM sqlite_sequence WHERE name = 'messages';
INSERT INTO sqlite_sequence (name, seq) SELECT 'messages', seq FROM keep_sequence;
DROP TABLE keep_sequence;
INSERT INTO human_intro_notices SELECT * FROM keep_notices;
DROP TABLE keep_notices;
