-- 平台共用技能：專案「選用」共用區的技能（引用，不複製）。共用技能本身存在 skills，project 固定為 __shared__
CREATE TABLE IF NOT EXISTS skill_uses (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  project TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL,                  -- 共用技能名稱（用上架中的最新版）
  roles TEXT COLLATE "C" NOT NULL DEFAULT '[]',    -- 這個專案發給誰，格式同 skills.roles
  by_id TEXT COLLATE "C" NOT NULL,
  at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (project, name)
);
CREATE INDEX IF NOT EXISTS idx_skill_uses_name ON skill_uses (name);
