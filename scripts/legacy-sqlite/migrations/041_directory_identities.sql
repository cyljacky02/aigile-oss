CREATE TABLE IF NOT EXISTS directory_identities (
  scope TEXT NOT NULL,
  directory_id TEXT NOT NULL,
  participant_id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  confirmed_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  disabled_at INTEGER,
  PRIMARY KEY (scope, directory_id)
);
ALTER TABLE devices ADD COLUMN login_provider TEXT NOT NULL DEFAULT 'local';
