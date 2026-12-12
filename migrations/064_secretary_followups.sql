-- Catch-up of secretary work. A re-notification is a new wake round for an item;
-- each subscription records the round it last received and when it first
-- accepted any round. Follow-ups keep Aigile's clock and the chase per reminder.
ALTER TABLE secretary_alerts ADD COLUMN wake_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secretary_rule_runs ADD COLUMN wake_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secretary_deliveries ADD COLUMN wake_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secretary_deliveries ADD COLUMN first_accepted_at TEXT;
UPDATE secretary_deliveries SET first_accepted_at = accepted_at WHERE accepted_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS secretary_followups (
  item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  project TEXT NOT NULL,
  since TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  evidence TEXT,
  owner_reminded_at TEXT,
  closed_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secretary_followups_agent ON secretary_followups (workspace_id, agent_id, owner_id, closed_at);
