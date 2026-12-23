ALTER TABLE participants ADD COLUMN workspace_removed_at TEXT;
ALTER TABLE workspace_members ADD COLUMN display_name TEXT;
ALTER TABLE invites ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE invites ADD COLUMN admission TEXT;
CREATE INDEX IF NOT EXISTS idx_invites_workspace_created ON invites (workspace_id, created_at);
