ALTER TABLE participants ADD COLUMN workspace_removed_at TEXT COLLATE "C";
ALTER TABLE workspace_members ADD COLUMN display_name TEXT COLLATE "C";
ALTER TABLE invites ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
ALTER TABLE invites ADD COLUMN admission TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_invites_workspace_created ON invites (workspace_id, created_at);
