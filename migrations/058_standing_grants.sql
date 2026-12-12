CREATE TABLE IF NOT EXISTS standing_grants (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  work_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  ended_at TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_standing_agent ON standing_grants (agent_id, owner_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_standing_scope ON standing_grants (project, ended_at);
