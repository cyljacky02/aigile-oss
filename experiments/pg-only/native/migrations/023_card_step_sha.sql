-- 流程步驟「回報 SHA」標完成時帶的 SHA，後面的內建動作「比較已上傳（腳本）」比這一版（只加欄位，舊資料為 NULL）
ALTER TABLE card_steps ADD COLUMN sha TEXT COLLATE "C";
