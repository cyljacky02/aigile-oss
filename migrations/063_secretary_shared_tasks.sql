-- One task, many execution surfaces: Web Work and dots share each task's state,
-- while every subscription keeps its own delivery and every reader its own read
-- position. Client hints only label a surface.
ALTER TABLE secretary_subscriptions ADD COLUMN surface TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE secretary_alerts ADD COLUMN task_state TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE secretary_alerts ADD COLUMN task_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE secretary_alerts ADD COLUMN task_surface TEXT;
ALTER TABLE secretary_alerts ADD COLUMN task_position TEXT;
ALTER TABLE secretary_alerts ADD COLUMN task_note TEXT;
ALTER TABLE secretary_alerts ADD COLUMN task_at TEXT;
ALTER TABLE secretary_alerts ADD COLUMN claim_until TEXT;
CREATE TABLE IF NOT EXISTS secretary_deliveries (
  subscription_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  accepted_at TEXT,
  last_status INTEGER,
  PRIMARY KEY (subscription_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_secretary_deliveries_event ON secretary_deliveries (event_id);
CREATE INDEX IF NOT EXISTS idx_secretary_deliveries_item ON secretary_deliveries (item_id);
CREATE TABLE IF NOT EXISTS secretary_reads (
  item_id TEXT NOT NULL,
  position TEXT NOT NULL,
  surface TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY (item_id, position)
);
-- Reminders already accepted before the upgrade are not sent again to the live
-- subscriptions of the same agent; earlier reads keep one unattributed position.
INSERT INTO secretary_deliveries (subscription_id, item_id, kind, event_id, attempts, sent_at, accepted_at, last_status)
SELECT s.id, a.id, 'alert', a.event_id, a.attempts, a.sent_at, a.accepted_at, a.last_status
FROM secretary_alerts a JOIN secretary_subscriptions s
  ON s.workspace_id = a.workspace_id AND s.agent_id = a.agent_id AND s.owner_id = a.owner_id
WHERE a.accepted_at IS NOT NULL AND s.ended_at IS NULL;
INSERT INTO secretary_deliveries (subscription_id, item_id, kind, event_id, attempts, sent_at, accepted_at, last_status)
SELECT s.id, w.run_id, 'rule_run', w.event_id, w.attempts, w.sent_at, w.accepted_at, w.last_status
FROM secretary_rule_wakes w JOIN secretary_rule_runs r ON r.id = w.run_id JOIN secretary_rules u ON u.id = r.rule_id
  JOIN secretary_subscriptions s ON s.workspace_id = u.workspace_id AND s.agent_id = u.agent_id AND s.owner_id = u.owner_id
WHERE w.accepted_at IS NOT NULL AND s.ended_at IS NULL;
INSERT INTO secretary_reads (item_id, position, surface, read_at)
SELECT id, 'legacy', 'unknown', read_at FROM secretary_alerts WHERE read_at IS NOT NULL;
