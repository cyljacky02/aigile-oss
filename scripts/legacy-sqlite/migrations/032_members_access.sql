-- 先建立預設工作區，既有帳號、成員與專案 ID 繼續沿用。
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  create_projects TEXT NOT NULL DEFAULT 'admins',
  revision INTEGER NOT NULL DEFAULT 0
);
INSERT INTO workspaces (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;
ALTER TABLE participants ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE participants ADD COLUMN platform_role TEXT NOT NULL DEFAULT 'none';
ALTER TABLE projects ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE projects ADD COLUMN visibility TEXT NOT NULL DEFAULT 'review';
