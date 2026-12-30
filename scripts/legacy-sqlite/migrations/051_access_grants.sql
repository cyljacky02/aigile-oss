-- 授權改成一筆一列。現階段由舊欄位投影而來，只供比對，還不影響任何權限判斷。
CREATE TABLE IF NOT EXISTS access_grants (
  subject_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  source TEXT NOT NULL,
  role TEXT NOT NULL,
  granted_by TEXT,
  granted_at TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (subject_id, resource_type, resource_id, source)
);
CREATE INDEX IF NOT EXISTS idx_access_grants_resource ON access_grants (resource_type, resource_id);
