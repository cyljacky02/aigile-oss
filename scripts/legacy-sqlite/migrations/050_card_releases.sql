ALTER TABLE cards ADD COLUMN is_release INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cards ADD COLUMN release_card_seq INTEGER REFERENCES cards(seq) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_cards_release ON cards (release_card_seq);
CREATE INDEX IF NOT EXISTS idx_cards_release_project ON cards (project, is_release);

-- The platform's 2.0.1–2.0.12 release cards use this deployment workflow.
-- Match that workflow as well as the version so unrelated cards with a numeric title are excluded.
UPDATE cards SET is_release = 1
WHERE type = '工作'
  AND title IN ('2.0.1', '2.0.2', '2.0.3', '2.0.4', '2.0.5', '2.0.6',
                '2.0.7', '2.0.8', '2.0.9', '2.0.10', '2.0.11', '2.0.12')
  AND EXISTS (SELECT 1 FROM card_flows f WHERE f.card_seq = cards.seq
    AND f.flow_id = 'ad36885d-ba6b-4660-90d9-1a9d1f5a1055');

-- Backfill past versions only. Keep all existing parent links.
UPDATE cards SET release_card_seq = parent_seq
WHERE type IN ('工作', '阻塞') AND is_release = 0
  AND EXISTS (SELECT 1 FROM cards r WHERE r.seq = cards.parent_seq
    AND r.project = cards.project AND r.is_release = 1 AND r.title <> '2.0.12');
