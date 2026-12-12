CREATE TABLE IF NOT EXISTS secretary_approvals (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  receipt TEXT,
  UNIQUE (grant_id, action, request_id)
);
