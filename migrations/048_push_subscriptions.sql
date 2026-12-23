-- 推播通知：哪個人的哪台裝置要收。裝置登出（devices.revoked_at）就不再送
CREATE TABLE IF NOT EXISTS push_subscriptions (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  participant_id TEXT COLLATE "C" NOT NULL,
  device_id TEXT COLLATE "C" NOT NULL,
  endpoint TEXT COLLATE "C" NOT NULL UNIQUE,       -- 瀏覽器給的推播網址
  p256dh TEXT COLLATE "C" NOT NULL,
  auth TEXT COLLATE "C" NOT NULL,
  label TEXT COLLATE "C" NOT NULL DEFAULT '',      -- 瀏覽器 · 系統
  created_at TEXT COLLATE "C" NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_person ON push_subscriptions (participant_id);
