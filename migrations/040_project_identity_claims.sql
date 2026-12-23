CREATE TABLE IF NOT EXISTS project_identity_claims (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  kind TEXT COLLATE "C" NOT NULL,
  value TEXT COLLATE "C" NOT NULL,
  project_id TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (kind, value)
);
CREATE INDEX IF NOT EXISTS idx_project_claims_project ON project_identity_claims (project_id, kind);
