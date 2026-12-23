-- 流程的通知、呼叫 API、跑腳本的執行紀錄與重試。只加一張新表，舊表不動
CREATE TABLE IF NOT EXISTS flow_runs (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  project TEXT COLLATE "C" NOT NULL,
  card_seq BIGINT NOT NULL,
  step_id TEXT COLLATE "C" NOT NULL,
  kind TEXT COLLATE "C" NOT NULL,              -- notify | api | script
  ev TEXT COLLATE "C" NOT NULL,                -- start | done | back | stuck | run
  ref TEXT COLLATE "C" NOT NULL,               -- 通知對象（JSON）、連線 id、腳本 id
  dedupe TEXT COLLATE "C" NOT NULL UNIQUE,     -- 同一件事只排一次
  state TEXT COLLATE "C" NOT NULL,             -- queued | sending | waiting | ok | failed | off
  tries BIGINT NOT NULL DEFAULT 0,
  max_tries BIGINT NOT NULL DEFAULT 1,
  next_at BIGINT,                 -- 排程下次要看的時間（重送、逾時）
  launcher_id TEXT COLLATE "C",
  claim_hash TEXT COLLATE "C",
  result TEXT COLLATE "C",
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flow_runs_card ON flow_runs (card_seq);
CREATE INDEX IF NOT EXISTS idx_flow_runs_open ON flow_runs (next_at) WHERE state IN ('queued', 'sending', 'waiting');
