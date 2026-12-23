-- 雲端 AI（第一階段）：模型設定、每隻雲端 AI 的設定、每輪用量。不改現有的表
CREATE TABLE IF NOT EXISTS model_connections (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  name TEXT COLLATE "C" NOT NULL,
  kind TEXT COLLATE "C" NOT NULL,                       -- gemini | openai | anthropic | ollama | custom
  url TEXT COLLATE "C" NOT NULL,
  key_enc TEXT COLLATE "C" NOT NULL DEFAULT '',         -- 用主密鑰 AES-GCM 加密後的金鑰；空＝不需要金鑰
  key_last4 TEXT COLLATE "C" NOT NULL DEFAULT '',
  models TEXT COLLATE "C" NOT NULL DEFAULT '[]',        -- 勾選給 AI 用的模型（JSON 陣列）
  status TEXT COLLATE "C" NOT NULL DEFAULT 'untested',  -- untested | ok | key_error | quota | unreachable | model_error | error
  last_test TEXT COLLATE "C" NOT NULL DEFAULT '',
  last_test_at BIGINT NOT NULL DEFAULT 0,
  notified_at BIGINT NOT NULL DEFAULT 0,   -- 出錯已通知管理員（同一組只通知一次，測試連線成功後歸零）
  created_by TEXT COLLATE "C",
  created_at TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL
);
CREATE TABLE IF NOT EXISTS cloud_agents (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  ai_id TEXT COLLATE "C" PRIMARY KEY,
  connection_id TEXT COLLATE "C" NOT NULL,
  model TEXT COLLATE "C" NOT NULL,
  max_tools BIGINT NOT NULL DEFAULT 20,
  max_tokens BIGINT NOT NULL DEFAULT 50000,
  state TEXT COLLATE "C" NOT NULL DEFAULT 'ready',      -- ready | retry | error（叫不醒）
  state_note TEXT COLLATE "C" NOT NULL DEFAULT '',
  pending BIGINT NOT NULL DEFAULT 0,       -- 跑的時候又被叫醒：這輪結束再跑一輪
  updated_at BIGINT NOT NULL DEFAULT 0,
  token_enc TEXT COLLATE "C" NOT NULL DEFAULT ''           -- 這隻 AI 的 Token 原文（用主密鑰加密；資料表只存雜湊，伺服器替它打 API 時用）
);
CREATE INDEX IF NOT EXISTS idx_cloud_agents_conn ON cloud_agents (connection_id);
CREATE TABLE IF NOT EXISTS cloud_runs (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  ai_id TEXT COLLATE "C" NOT NULL,
  started_at BIGINT NOT NULL,
  ended_at BIGINT NOT NULL DEFAULT 0,
  reason TEXT COLLATE "C" NOT NULL DEFAULT '',
  tools BIGINT NOT NULL DEFAULT 0,
  tokens BIGINT NOT NULL DEFAULT 0,
  result TEXT COLLATE "C" NOT NULL DEFAULT 'running',   -- running | replied | idle | limit | error
  note TEXT COLLATE "C" NOT NULL DEFAULT '',
  state TEXT COLLATE "C" NOT NULL DEFAULT '',           -- 跑到一半的對話（JSON）；結束清空
  lease_until BIGINT NOT NULL DEFAULT 0,   -- 有程式正在跑這一步
  retry_at BIGINT NOT NULL DEFAULT 0,      -- 連不到時排定的重試時間
  retries BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cloud_runs_ai ON cloud_runs (ai_id, started_at);
CREATE INDEX IF NOT EXISTS idx_cloud_runs_result ON cloud_runs (result, lease_until);
