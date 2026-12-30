-- 授權改成一筆一列。現階段由舊欄位投影而來，只供比對，還不影響任何權限判斷。
CREATE TABLE IF NOT EXISTS access_grants (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  subject_id TEXT COLLATE "C" NOT NULL,
  resource_type TEXT COLLATE "C" NOT NULL,
  resource_id TEXT COLLATE "C" NOT NULL,
  source TEXT COLLATE "C" NOT NULL,
  role TEXT COLLATE "C" NOT NULL,
  granted_by TEXT COLLATE "C",
  granted_at TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT,
  PRIMARY KEY (subject_id, resource_type, resource_id, source)
);
CREATE INDEX IF NOT EXISTS idx_access_grants_resource ON access_grants (resource_type, resource_id);
