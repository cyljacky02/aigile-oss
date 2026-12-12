CREATE TABLE IF NOT EXISTS secretary_subscriptions (
  id TEXT PRIMARY KEY,
  grant_hash TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  projects TEXT NOT NULL,
  work TEXT NOT NULL,
  sealed TEXT NOT NULL,
  started_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  ended_at TEXT,
  end_reason TEXT,
  last_sent_at TEXT,
  last_status INTEGER
);
CREATE INDEX IF NOT EXISTS idx_secretary_subscriptions_live ON secretary_subscriptions (ended_at, expires_at);
CREATE INDEX IF NOT EXISTS idx_secretary_subscriptions_agent ON secretary_subscriptions (workspace_id, agent_id, owner_id);
CREATE TABLE IF NOT EXISTS secretary_alerts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  blocked_since TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER,
  read_at TEXT,
  resolved_at TEXT,
  resolution TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secretary_alerts_open ON secretary_alerts (agent_id, card_uid) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_secretary_alerts_agent ON secretary_alerts (workspace_id, agent_id, owner_id, detected_at);
CREATE TABLE IF NOT EXISTS secretary_rule_wakes (
  run_id TEXT PRIMARY KEY,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER
);
