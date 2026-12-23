-- 知識庫上層：AI 寫的知識頁（有價值，重寫要花 token）
-- 不需核准：status 只用 published／stale；reviewed_by、reviewed_at 先保留，之後要加核准流程時用
-- docs 加整理排程：kb_org＝todo（排在整理卡裡、還沒寫頁）；kb_card＝哪張整理卡（cards.seq）
CREATE TABLE IF NOT EXISTS kb_pages (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,id TEXT COLLATE "C" PRIMARY KEY, project TEXT COLLATE "C" NOT NULL, kind TEXT COLLATE "C" NOT NULL, title TEXT COLLATE "C" NOT NULL, summary TEXT COLLATE "C" NOT NULL DEFAULT '', body TEXT COLLATE "C" NOT NULL, sources TEXT COLLATE "C" NOT NULL DEFAULT '[]', status TEXT COLLATE "C" NOT NULL, author_id TEXT COLLATE "C" NOT NULL, reviewed_by TEXT COLLATE "C", reviewed_at TEXT COLLATE "C", card_id TEXT COLLATE "C", notices TEXT COLLATE "C" NOT NULL DEFAULT '[]', stale_note TEXT COLLATE "C", stale_at TEXT COLLATE "C", update_card BIGINT, created_at TEXT COLLATE "C" NOT NULL, updated_at TEXT COLLATE "C" NOT NULL, deleted_at TEXT COLLATE "C", deleted_by TEXT COLLATE "C");
CREATE INDEX IF NOT EXISTS idx_kb_pages ON kb_pages (project, status, deleted_at);
ALTER TABLE docs ADD COLUMN kb_org TEXT COLLATE "C";
ALTER TABLE docs ADD COLUMN kb_card BIGINT;
