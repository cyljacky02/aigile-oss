CREATE TABLE IF NOT EXISTS chatgpt_grants (
  ai_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  challenge TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  code_until BIGINT NOT NULL,
  access_hash TEXT UNIQUE,
  refresh_hash TEXT UNIQUE,
  access_until BIGINT,
  expires_at BIGINT NOT NULL,
  verified_at TEXT
);
