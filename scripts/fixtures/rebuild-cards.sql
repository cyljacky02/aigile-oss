-- 重建 cards 的範例（以 2.1.0 的結構為準，migration-safety-test 會跑）：把 title 改成有預設值。步驟說明見 CONTRIBUTING.md「資料表變更」
-- 1. 用到這張表的觸發器先拿掉，升級後 schema.sql 會建回來
DROP TRIGGER flow_deliver_card_created;
DROP TRIGGER flow_deliver_card_updated;
DROP TRIGGER flow_deliver_review;
-- 2. 參照這張表的資料先移開，包括卡片指向卡片的欄位
CREATE TABLE keep_links AS SELECT * FROM card_links;
DELETE FROM card_links;
CREATE TABLE keep_attachments AS SELECT * FROM card_attachments;
DELETE FROM card_attachments;
CREATE TABLE keep_parents AS SELECT seq, parent_seq, release_card_seq FROM cards;
UPDATE cards SET parent_seq = NULL, release_card_seq = NULL;
-- 流水號也要記下來，不然最後幾筆刪掉過的站會重複使用編號
CREATE TABLE keep_sequence AS SELECT seq FROM sqlite_sequence WHERE name = 'cards';
-- 3. 建新表、搬資料、換名字。欄位一定要列出來：從舊版升級的站，欄位順序跟 schema.sql 不同
CREATE TABLE cards_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL DEFAULT '工作',
  title TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  owner_id TEXT,
  status TEXT NOT NULL DEFAULT '待整理',
  next TEXT NOT NULL DEFAULT '',
  blocker TEXT NOT NULL DEFAULT '',
  wait_for_id TEXT,
  criteria TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  request_id TEXT,
  done_by TEXT, done_at TEXT,
  verified_by TEXT, verified_at TEXT,
  decider_id TEXT, proposer_id TEXT,
  question TEXT NOT NULL DEFAULT '', recommendation TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '',
  impact TEXT NOT NULL DEFAULT '', after_next TEXT NOT NULL DEFAULT '',
  decision_result TEXT, decision_by TEXT, decision_at TEXT, decision_note TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '',
  proj_no INTEGER,
  parent_seq INTEGER REFERENCES cards(seq),
  is_release INTEGER NOT NULL DEFAULT 0,
  release_card_seq INTEGER REFERENCES cards(seq) ON DELETE SET NULL,
  status_id INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO cards_new (
  seq, uid, type, title, reason, owner_id, status, next, blocker, wait_for_id, criteria, created_by,
  request_id, done_by, done_at, verified_by, verified_at, decider_id, proposer_id, question, recommendation,
  options, impact, after_next, decision_result, decision_by, decision_at, decision_note, project, proj_no,
  parent_seq, is_release, release_card_seq, status_id, version, created_at, updated_at
) SELECT
  seq, uid, type, title, reason, owner_id, status, next, blocker, wait_for_id, criteria, created_by,
  request_id, done_by, done_at, verified_by, verified_at, decider_id, proposer_id, question, recommendation,
  options, impact, after_next, decision_result, decision_by, decision_at, decision_note, project, proj_no,
  parent_seq, is_release, release_card_seq, status_id, version, created_at, updated_at
FROM cards;
DROP TABLE cards;
ALTER TABLE cards_new RENAME TO cards;
-- 4. 放回來。keep_… 是照原表複製的，欄位順序一定相同，可以用 SELECT *
DELETE FROM sqlite_sequence WHERE name = 'cards';
INSERT INTO sqlite_sequence (name, seq) SELECT 'cards', seq FROM keep_sequence;
DROP TABLE keep_sequence;
UPDATE cards SET parent_seq = (SELECT k.parent_seq FROM keep_parents k WHERE k.seq = cards.seq),
  release_card_seq = (SELECT k.release_card_seq FROM keep_parents k WHERE k.seq = cards.seq);
INSERT INTO card_links SELECT * FROM keep_links;
INSERT INTO card_attachments SELECT * FROM keep_attachments;
DROP TABLE keep_links;
DROP TABLE keep_attachments;
DROP TABLE keep_parents;
