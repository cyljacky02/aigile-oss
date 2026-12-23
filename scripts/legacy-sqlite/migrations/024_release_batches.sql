CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_project ON batches (project, updated_at);

CREATE TABLE IF NOT EXISTS batch_versions (
  batch_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (batch_id, version)
);

CREATE TABLE IF NOT EXISTS card_exceptions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  repo TEXT,
  from_sha TEXT,
  to_sha TEXT,
  round_id TEXT,
  reason TEXT NOT NULL,
  details TEXT NOT NULL,
  by_id TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_card_exceptions_card ON card_exceptions (card_seq, seq);
