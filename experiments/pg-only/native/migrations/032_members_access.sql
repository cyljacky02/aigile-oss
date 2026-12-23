-- 先建立預設工作區，既有帳號、成員與專案 ID 繼續沿用。
CREATE TABLE IF NOT EXISTS workspaces (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  name TEXT COLLATE "C" NOT NULL DEFAULT '',
  create_projects TEXT COLLATE "C" NOT NULL DEFAULT 'admins',
  revision BIGINT NOT NULL DEFAULT 0
);
INSERT INTO workspaces (id) VALUES ('default') ON CONFLICT (id) DO NOTHING;
ALTER TABLE participants ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
ALTER TABLE participants ADD COLUMN platform_role TEXT COLLATE "C" NOT NULL DEFAULT 'none';
ALTER TABLE projects ADD COLUMN workspace_id TEXT COLLATE "C" NOT NULL DEFAULT 'default';
ALTER TABLE projects ADD COLUMN visibility TEXT COLLATE "C" NOT NULL DEFAULT 'review';
