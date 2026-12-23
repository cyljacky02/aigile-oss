-- 每人同意紀錄與每卡流程進度（只新增表與索引，不動既有資料）
-- 同意紀錄：人類回覆 AI 的請示時，伺服器照回覆內容記下同意了哪一項；同一人同一項只記一次
CREATE TABLE IF NOT EXISTS approvals (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  message_id TEXT COLLATE "C" NOT NULL,
  reply_id TEXT COLLATE "C" NOT NULL,
  project TEXT COLLATE "C",
  action TEXT COLLATE "C" NOT NULL,
  repo TEXT COLLATE "C" NOT NULL DEFAULT '',
  target TEXT COLLATE "C" NOT NULL DEFAULT '',
  participant_id TEXT COLLATE "C" NOT NULL,
  at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (message_id, action, repo, target, participant_id)
);
-- 每卡流程進度：手動標的完成／跳過，記在流程哪個 revision；改流程後 stepId 沒變的照舊算過
CREATE TABLE IF NOT EXISTS card_steps (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  card_seq BIGINT NOT NULL,
  flow_id TEXT COLLATE "C" NOT NULL,
  step_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C",
  status TEXT COLLATE "C" NOT NULL,
  revision BIGINT NOT NULL,
  reason TEXT COLLATE "C",
  by_id TEXT COLLATE "C" NOT NULL,
  at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (card_seq, flow_id, step_id)
);
-- 請示掛在哪張卡：讀請示時用訊息找卡
CREATE INDEX IF NOT EXISTS idx_card_msgs_msg ON card_msgs (message_id);
