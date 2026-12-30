ALTER TABLE workspaces ADD COLUMN delete_own_messages TEXT COLLATE "C" NOT NULL DEFAULT 'members';
ALTER TABLE workspaces ADD COLUMN recovery_days BIGINT NOT NULL DEFAULT 30;
