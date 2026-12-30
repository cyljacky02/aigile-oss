CREATE TABLE IF NOT EXISTS workspace_members (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id TEXT COLLATE "C" NOT NULL,
  participant_id TEXT COLLATE "C" NOT NULL,
  role TEXT COLLATE "C" NOT NULL DEFAULT 'member',
  PRIMARY KEY (workspace_id, participant_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_actor ON workspace_members (participant_id, workspace_id);
ALTER TABLE messages ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
CREATE TABLE IF NOT EXISTS project_creation_requests (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  workspace_id TEXT COLLATE "C" NOT NULL,
  requester_id TEXT COLLATE "C" NOT NULL,
  request_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  reason TEXT COLLATE "C" NOT NULL DEFAULT '',
  spec TEXT COLLATE "C" NOT NULL,
  status TEXT COLLATE "C" NOT NULL DEFAULT 'pending',
  project_id TEXT COLLATE "C",
  decided_by TEXT COLLATE "C",
  decided_reason TEXT COLLATE "C",
  decided_at TEXT COLLATE "C",
  created_at TEXT COLLATE "C" NOT NULL,
  UNIQUE (workspace_id, requester_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_creation_open ON project_creation_requests (workspace_id, requester_id, name) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_project_creation_inbox ON project_creation_requests (workspace_id, status, created_at);
