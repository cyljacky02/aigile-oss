ALTER TABLE workspaces ADD COLUMN recovery_days_override BIGINT;
-- Keep explicitly saved windows, including 30 days. Untouched workspaces inherit the platform setting.
UPDATE workspaces SET recovery_days_override = recovery_days
WHERE recovery_days <> 30 OR EXISTS (
  SELECT 1 FROM audit_log WHERE workspace_id = workspaces.id AND action = 'workspace.recovery_policy'
);
ALTER TABLE projects ADD COLUMN purged_at TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_projects_purge_due ON projects (purge_at, id) WHERE deleted_at IS NOT NULL AND purged_at IS NULL;
-- The original hard-delete route wrote these records before workspaces existed.
INSERT INTO audit_log (workspace_id, actor_id, action, target_id, at)
SELECT 'default', actor, 'project.legacy_purge', project_id, deleted_at
FROM (
  SELECT CASE WHEN pg_input_is_valid(value, 'json') THEN (value::json ->> 'by') END AS actor,
    CASE WHEN pg_input_is_valid(value, 'json') THEN (value::json ->> 'projectId') END AS project_id,
    CASE WHEN pg_input_is_valid(value, 'json') THEN (value::json ->> 'at') END AS deleted_at
  FROM app_settings WHERE key >= 'pdel:' AND key < 'pdel;'
) AS previous_deletions
WHERE project_id IS NOT NULL AND deleted_at IS NOT NULL;
