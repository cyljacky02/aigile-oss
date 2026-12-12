-- Questions an external secretary asked about anomalies (work not accepted,
-- blocked work, stalled decisions, card and message contradictions), with the
-- reply, acceptance, owner approval and owner reminder tracked apart.
CREATE TABLE IF NOT EXISTS secretary_asks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  card_uid TEXT NOT NULL,
  card_number TEXT NOT NULL,
  monitor TEXT NOT NULL,
  anomaly_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  evidence TEXT NOT NULL,
  stage TEXT NOT NULL,
  message_id TEXT,
  asked_at TEXT,
  due_at TEXT,
  replied_at TEXT,
  reply_message_id TEXT,
  accepted_at TEXT,
  approval_id TEXT,
  reminded_at TEXT,
  closed_at TEXT,
  close_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_asks_agent ON secretary_asks (workspace_id, agent_id, owner_id, stage);
