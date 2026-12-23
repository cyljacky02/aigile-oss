ALTER TABLE cards ADD COLUMN parent_seq INTEGER REFERENCES cards(seq);
CREATE INDEX IF NOT EXISTS idx_cards_parent ON cards (parent_seq);

-- Keep the most recent active collection link for each card, excluding cycles.
WITH RECURSIVE ranked AS (
  SELECT child.seq AS child_seq, parent.seq AS parent_seq,
         ROW_NUMBER() OVER (PARTITION BY child.seq ORDER BY joined.seq DESC) AS priority
  FROM card_step_events joined
  JOIN cards parent ON parent.seq = joined.card_seq
  JOIN cards child ON child.seq = CAST(json_extract(joined.value, '$.from') AS INTEGER)
  WHERE joined.step_id = '_stage' AND joined.ev = 'stageJoin'
    AND parent.project = child.project AND parent.seq <> child.seq
    AND parent.status NOT IN ('已完成', '已取消', '已封存')
    AND parent.type NOT IN ('決策', '人類紀錄') AND child.type NOT IN ('決策', '人類紀錄')
    AND NOT EXISTS (SELECT 1 FROM card_step_events excluded
      WHERE excluded.card_seq = parent.seq AND excluded.step_id = '_stage'
        AND excluded.ev = 'collectionUrgentOut' AND excluded.round = joined.seq)
), newest AS (
  SELECT child_seq, parent_seq FROM ranked WHERE priority = 1
), ancestry(child_seq, ancestor_seq) AS (
  SELECT child_seq, parent_seq FROM newest
  UNION
  SELECT a.child_seq, p.parent_seq FROM ancestry a JOIN newest p ON p.child_seq = a.ancestor_seq
)
UPDATE cards SET parent_seq = (
  SELECT parent_seq FROM newest WHERE child_seq = cards.seq
), version = version + 1
WHERE seq IN (
  SELECT n.child_seq FROM newest n
  WHERE NOT EXISTS (SELECT 1 FROM ancestry a WHERE a.child_seq = n.child_seq AND a.ancestor_seq = n.child_seq)
);
