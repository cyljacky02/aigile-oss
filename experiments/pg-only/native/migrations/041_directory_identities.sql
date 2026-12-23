CREATE TABLE IF NOT EXISTS directory_identities (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  scope TEXT COLLATE "C" NOT NULL,
  directory_id TEXT COLLATE "C" NOT NULL,
  participant_id TEXT COLLATE "C" NOT NULL UNIQUE,
  display_name TEXT COLLATE "C" NOT NULL,
  confirmed_at BIGINT NOT NULL,
  checked_at BIGINT NOT NULL DEFAULT 0,
  disabled_at BIGINT,
  PRIMARY KEY (scope, directory_id)
);
ALTER TABLE devices ADD COLUMN login_provider TEXT COLLATE "C" NOT NULL DEFAULT 'local';
