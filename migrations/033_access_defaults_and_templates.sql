-- 保留舊成員權限來源，首次升級將既有管理員映射為平台管理員。
UPDATE participants SET platform_role = 'admin' WHERE kind = 'human' AND status = 'active' AND is_admin = 1;
CREATE TABLE IF NOT EXISTS project_templates (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  workspace_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,
  visibility TEXT COLLATE "C" NOT NULL,
  statuses_json TEXT COLLATE "C" NOT NULL,
  retired_at TEXT COLLATE "C"
);
CREATE INDEX IF NOT EXISTS idx_project_templates_active ON project_templates (workspace_id, name, id) WHERE retired_at IS NULL;
