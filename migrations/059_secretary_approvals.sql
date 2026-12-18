CREATE TABLE IF NOT EXISTS secretary_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  receipt TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (agent_id, action, request_id)
);
CREATE INDEX IF NOT EXISTS idx_secretary_approvals_owner ON secretary_approvals (workspace_id, owner_id, state);
