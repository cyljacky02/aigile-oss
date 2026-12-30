-- 卡片順序：數字大的在欄內上面，單位是微秒時間。board_moved_at 只給增量同步用，排序不動 updated_at。
ALTER TABLE cards ADD COLUMN board_order BIGINT NOT NULL DEFAULT 0;
ALTER TABLE cards ADD COLUMN board_moved_at TEXT COLLATE "C";
UPDATE cards SET board_order = COALESCE(ROUND(EXTRACT(EPOCH FROM NULLIF(updated_at, '')::timestamptz) * 1000)::BIGINT * 1000, 0);
CREATE INDEX IF NOT EXISTS idx_cards_board_order ON cards (project, board_order);
CREATE INDEX IF NOT EXISTS idx_cards_board_moved ON cards (board_moved_at);
