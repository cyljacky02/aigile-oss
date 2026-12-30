ALTER TABLE workspaces ADD COLUMN delete_own_messages TEXT NOT NULL DEFAULT 'members';
ALTER TABLE workspaces ADD COLUMN recovery_days INTEGER NOT NULL DEFAULT 30;
