CREATE TABLE IF NOT EXISTS card_attachments (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  doc_id TEXT COLLATE "C" PRIMARY KEY REFERENCES docs(id),
  card_seq BIGINT NOT NULL REFERENCES cards(seq),
  note_id BIGINT REFERENCES card_log(id),
  human_only BIGINT NOT NULL DEFAULT 0 CHECK (human_only IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_card_attachments_card ON card_attachments(card_seq);
