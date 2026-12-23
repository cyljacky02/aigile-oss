-- 保留舊成員權限來源，首次升級將既有管理員映射為平台管理員。
UPDATE participants SET platform_role = 'admin' WHERE kind = 'human' AND status = 'active' AND is_admin = 1;
CREATE TABLE IF NOT EXISTS project_templates (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  visibility TEXT NOT NULL,
  statuses_json TEXT NOT NULL,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_project_templates_active ON project_templates (workspace_id, name, id) WHERE retired_at IS NULL;
