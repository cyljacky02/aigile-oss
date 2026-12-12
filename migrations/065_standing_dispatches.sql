-- Work the external secretary assigns inside a standing grant. Each row keeps
-- the original grant; every run rechecks it, and a lapsed grant stops the row
-- for good. The card's own request key admits one card per row.
CREATE TABLE IF NOT EXISTS standing_dispatches (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  work_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  title TEXT NOT NULL,
  payload TEXT NOT NULL,
  not_before TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  card_seq INTEGER,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_standing_dispatch_request ON standing_dispatches (agent_id, request_id);
CREATE INDEX IF NOT EXISTS idx_standing_dispatch_due ON standing_dispatches (state, not_before);
CREATE INDEX IF NOT EXISTS idx_standing_dispatch_grant ON standing_dispatches (grant_id, title);
