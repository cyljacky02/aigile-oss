-- 新版流程每張卡的快照、步驟事件與大小紀錄。
-- 每張卡鎖的流程版本與快照（開關打開、流程有新版步驟時才寫）
CREATE TABLE IF NOT EXISTS card_flows (
  card_seq INTEGER PRIMARY KEY,
  flow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  snapshot TEXT NOT NULL,
  from_step TEXT,
  set_by TEXT NOT NULL,
  at TEXT NOT NULL,
  state TEXT -- 流程算好的欄與那一句話（JSON），看板讀這個，不逐張現算
);
-- 條件的回報、點頭、退件、退回、升級、放行、換版；退回計次、作廢重簽都從這張算
CREATE TABLE IF NOT EXISTS card_step_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  condition_id TEXT,
  ev TEXT NOT NULL,
  round INTEGER,
  value TEXT,
  reason TEXT,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_step_events_card ON card_step_events (card_seq, seq);
-- 卡片大小（沒設＝大改、沒動資料庫）；不改 cards 表，每次改都留一列
CREATE TABLE IF NOT EXISTS card_sizes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  size TEXT NOT NULL,
  touches_db INTEGER NOT NULL,
  reason TEXT,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_sizes_card ON card_sizes (card_seq, seq);
