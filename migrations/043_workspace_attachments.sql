ALTER TABLE files ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
UPDATE files SET workspace_id = COALESCE((SELECT workspace_id FROM messages WHERE id = files.message_id), 'default');
ALTER TABLE file_audit ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
UPDATE file_audit SET workspace_id = COALESCE(
  (SELECT workspace_id FROM files WHERE id = file_audit.file_id),
  (SELECT p.workspace_id FROM docs d JOIN projects p ON p.id = d.project WHERE d.id = file_audit.file_id),
  'default');
CREATE INDEX IF NOT EXISTS idx_file_audit_workspace_at ON file_audit (workspace_id, at);
