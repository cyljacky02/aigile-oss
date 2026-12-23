-- 流程的通知、呼叫 API、跑腳本的執行紀錄與重試。只加一張新表，舊表不動
CREATE TABLE IF NOT EXISTS flow_runs (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  card_seq INTEGER NOT NULL,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL,              -- notify | api | script
  ev TEXT NOT NULL,                -- start | done | back | stuck | run
  ref TEXT NOT NULL,               -- 通知對象（JSON）、連線 id、腳本 id
  dedupe TEXT NOT NULL UNIQUE,     -- 同一件事只排一次
  state TEXT NOT NULL,             -- queued | sending | waiting | ok | failed | off
  tries INTEGER NOT NULL DEFAULT 0,
  max_tries INTEGER NOT NULL DEFAULT 1,
  next_at INTEGER,                 -- 排程下次要看的時間（重送、逾時）
  launcher_id TEXT,
  claim_hash TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flow_runs_card ON flow_runs (card_seq);
CREATE INDEX IF NOT EXISTS idx_flow_runs_open ON flow_runs (next_at) WHERE state IN ('queued', 'sending', 'waiting');
