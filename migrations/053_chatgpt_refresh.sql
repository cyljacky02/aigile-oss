ALTER TABLE chatgpt_grants ADD COLUMN provider TEXT NOT NULL DEFAULT 'local';
CREATE TABLE IF NOT EXISTS chatgpt_used_refresh (
  token_hash TEXT PRIMARY KEY,
  grant_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chatgpt_refresh_expiry ON chatgpt_used_refresh (expires_at);
