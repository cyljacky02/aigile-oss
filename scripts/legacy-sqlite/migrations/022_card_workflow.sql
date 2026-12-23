-- 每人同意紀錄與每卡流程進度（只新增表與索引，不動既有資料）
-- 同意紀錄：人類回覆 AI 的請示時，伺服器照回覆內容記下同意了哪一項；同一人同一項只記一次
CREATE TABLE IF NOT EXISTS approvals (
  message_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  project TEXT,
  action TEXT NOT NULL,
  repo TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  participant_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (message_id, action, repo, target, participant_id)
);
-- 每卡流程進度：手動標的完成／跳過，記在流程哪個 revision；改流程後 stepId 沒變的照舊算過
CREATE TABLE IF NOT EXISTS card_steps (
  card_seq INTEGER NOT NULL,
  flow_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  name TEXT,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  reason TEXT,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (card_seq, flow_id, step_id)
);
-- 請示掛在哪張卡：讀請示時用訊息找卡
CREATE INDEX IF NOT EXISTS idx_card_msgs_msg ON card_msgs (message_id);
