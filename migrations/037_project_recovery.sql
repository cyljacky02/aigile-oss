ALTER TABLE projects ADD COLUMN deleted_at TEXT COLLATE "C";
ALTER TABLE projects ADD COLUMN deleted_by TEXT COLLATE "C";
ALTER TABLE projects ADD COLUMN purge_at TEXT COLLATE "C";
ALTER TABLE projects ADD COLUMN paused_ais TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_projects_recovery ON projects (workspace_id, purge_at);
