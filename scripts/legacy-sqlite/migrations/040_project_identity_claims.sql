CREATE TABLE IF NOT EXISTS project_identity_claims (
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  project_id TEXT NOT NULL,
  PRIMARY KEY (kind, value)
);
CREATE INDEX IF NOT EXISTS idx_project_claims_project ON project_identity_claims (project_id, kind);
