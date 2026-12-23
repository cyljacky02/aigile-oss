ALTER TABLE messages ADD COLUMN deleted_at TEXT COLLATE "C";
ALTER TABLE messages ADD COLUMN deleted_by TEXT COLLATE "C";
ALTER TABLE messages ADD COLUMN purge_at TEXT COLLATE "C";
ALTER TABLE messages ADD COLUMN clear_id TEXT COLLATE "C";
ALTER TABLE messages ADD COLUMN purged_at TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_messages_purge ON messages (purge_at) WHERE purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_clear ON messages (clear_id);
