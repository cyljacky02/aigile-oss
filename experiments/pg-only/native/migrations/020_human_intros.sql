CREATE TABLE IF NOT EXISTS human_intro_fields (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  participant_id TEXT COLLATE "C" NOT NULL,
  project TEXT COLLATE "C" NOT NULL DEFAULT '',
  field TEXT COLLATE "C" NOT NULL,
  value TEXT COLLATE "C" NOT NULL,
  updated_by TEXT COLLATE "C" NOT NULL,
  updated_at TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (participant_id, project, field)
);
CREATE TABLE IF NOT EXISTS human_intro_suggestions (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  participant_id TEXT COLLATE "C" NOT NULL,
  proposed_by TEXT COLLATE "C" NOT NULL,
  reason TEXT COLLATE "C" NOT NULL DEFAULT '',
  project TEXT COLLATE "C" NOT NULL,
  field TEXT COLLATE "C" NOT NULL,
  value TEXT COLLATE "C" NOT NULL,
  created_at TEXT COLLATE "C" NOT NULL,
  resolved_at TEXT COLLATE "C",
  resolution TEXT COLLATE "C"
);
CREATE INDEX IF NOT EXISTS idx_intro_pending ON human_intro_suggestions (participant_id, resolved_at);
CREATE TABLE IF NOT EXISTS human_intro_profile_notices (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  notification_id TEXT COLLATE "C" PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  author_id TEXT COLLATE "C" NOT NULL REFERENCES participants(id)
);
CREATE TABLE IF NOT EXISTS human_intro_notices (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  message_id TEXT COLLATE "C" PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  new_role TEXT COLLATE "C",
  new_responsibility TEXT COLLATE "C"
);
