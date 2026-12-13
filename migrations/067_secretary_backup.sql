-- Cloud-agent backup for a secretary's overdue work. Off unless the owner
-- designated one of their cloud agents for a project and authorized the extra
-- model cost; the authorization holds only for the cost terms it was given on.
CREATE TABLE IF NOT EXISTS secretary_backups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  terms TEXT NOT NULL,
  daily_limit INTEGER NOT NULL,
  authorized_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secretary_backups_active ON secretary_backups (agent_id, owner_id, project) WHERE ended_at IS NULL;
-- At most one takeover per reminder, whatever retries, processes or late executors do.
CREATE TABLE IF NOT EXISTS secretary_takeovers (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL UNIQUE,
  backup_config TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  backup_id TEXT NOT NULL,
  card_number TEXT NOT NULL,
  reason TEXT,
  basis TEXT NOT NULL,
  task_version INTEGER NOT NULL,
  run_id TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_takeovers_agent ON secretary_takeovers (workspace_id, agent_id, owner_id, created_at);
ALTER TABLE cloud_runs ADD COLUMN takeover_id TEXT;
