CREATE TABLE IF NOT EXISTS review_change_parts (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  card_seq BIGINT NOT NULL,
  round_id TEXT COLLATE "C" NOT NULL,
  file_index BIGINT NOT NULL,
  part BIGINT NOT NULL,
  lines TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (card_seq, round_id, file_index, part)
);
CREATE INDEX IF NOT EXISTS idx_review_change_expiry ON review_change_parts (expires_at);
CREATE TABLE IF NOT EXISTS review_change_sets (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  card_seq BIGINT NOT NULL,
  round_id TEXT COLLATE "C" NOT NULL,
  version TEXT COLLATE "C" NOT NULL,
  manifest TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (card_seq, round_id)
);
