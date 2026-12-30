CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (workspace_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_actor ON workspace_members (participant_id, workspace_id);
ALTER TABLE messages ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
CREATE TABLE IF NOT EXISTS project_creation_requests (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  name TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  spec TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  project_id TEXT,
  decided_by TEXT,
  decided_reason TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (workspace_id, requester_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_creation_open ON project_creation_requests (workspace_id, requester_id, name) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_project_creation_inbox ON project_creation_requests (workspace_id, status, created_at);
