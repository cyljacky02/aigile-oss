-- 從更早的版本升級到 2.1.1 的站，這一欄漏了 "C" 排序，跟全新安裝的不同。
ALTER TABLE cards ALTER COLUMN board_moved_at TYPE TEXT COLLATE "C";
