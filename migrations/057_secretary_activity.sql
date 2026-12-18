CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log (workspace_id, target_id, seq);
CREATE TABLE IF NOT EXISTS secretary_work (
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  work_id TEXT NOT NULL,
  project TEXT,
  card_uid TEXT,
  card_number TEXT,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, agent_id, owner_id, work_id)
);
