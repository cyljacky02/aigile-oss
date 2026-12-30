-- 知識庫底層：文件抽出來的純文字分段（可重建：刪掉後按「補建索引」重抽）
-- docs 加抽字狀態：kb_status（pending 抽字中／indexed 已抽字／original 只有原檔／secret 含疑似密鑰未建索引／failed 抽字失敗／full 全站字數已滿；空＝舊文件還沒建）
-- 只加表與欄位：舊版程式照常能跑
CREATE TABLE IF NOT EXISTS kb_chunks (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,id TEXT COLLATE "C" PRIMARY KEY, project TEXT COLLATE "C" NOT NULL, doc_id TEXT COLLATE "C" NOT NULL, idx BIGINT NOT NULL, section TEXT COLLATE "C" NOT NULL DEFAULT '', content TEXT COLLATE "C" NOT NULL, doc_sha256 TEXT COLLATE "C" NOT NULL, created_at TEXT COLLATE "C" NOT NULL);
CREATE INDEX IF NOT EXISTS idx_kb_chunks ON kb_chunks (project, doc_id, idx);
ALTER TABLE docs ADD COLUMN kb_status TEXT COLLATE "C";
ALTER TABLE docs ADD COLUMN kb_chunks BIGINT NOT NULL DEFAULT 0;
ALTER TABLE docs ADD COLUMN kb_chars BIGINT NOT NULL DEFAULT 0;
ALTER TABLE docs ADD COLUMN kb_truncated BIGINT NOT NULL DEFAULT 0;
ALTER TABLE docs ADD COLUMN kb_at TEXT COLLATE "C";
