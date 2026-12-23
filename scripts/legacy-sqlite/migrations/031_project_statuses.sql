-- 看板欄位與系統狀態分開。舊卡的空欄位依類別落到該專案排序第一欄。
CREATE TABLE IF NOT EXISTS project_statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  position INTEGER NOT NULL,
  color TEXT NOT NULL,
  UNIQUE (project, name)
);
CREATE INDEX IF NOT EXISTS idx_project_statuses_order ON project_statuses (project, position, id);
ALTER TABLE cards ADD COLUMN status_id INTEGER;
ALTER TABLE projects ADD COLUMN board_revision INTEGER NOT NULL DEFAULT 0;
