-- One row per external secretary write request. A retry with the same key and
-- arguments replays the stored outcome instead of writing again.
CREATE TABLE IF NOT EXISTS secretary_requests (
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, request_id)
);
