CREATE TABLE IF NOT EXISTS secretary_rules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  trigger_spec TEXT NOT NULL,
  timezone TEXT NOT NULL,
  action TEXT NOT NULL,
  notify TEXT NOT NULL,
  timeout_minutes INTEGER NOT NULL,
  on_timeout TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  source TEXT NOT NULL,
  request_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  active_since TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rules_request ON secretary_rules (agent_id, owner_id, request_id);
CREATE INDEX IF NOT EXISTS idx_rules_status ON secretary_rules (status);
CREATE TABLE IF NOT EXISTS secretary_rule_runs (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  slot_at TEXT NOT NULL,
  subject TEXT,
  state TEXT NOT NULL,
  digest TEXT,
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_at TEXT,
  closed_at TEXT,
  cleared_at TEXT,
  UNIQUE (rule_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_rule_runs_state ON secretary_rule_runs (rule_id, state);
