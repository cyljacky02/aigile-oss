ALTER TABLE audit_log ADD COLUMN actor_account_id TEXT COLLATE "C";
ALTER TABLE project_creation_requests ADD COLUMN decided_account_id TEXT COLLATE "C";
