-- 推播通知：哪個人的哪台裝置要收。裝置登出（devices.revoked_at）就不再送
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,       -- 瀏覽器給的推播網址
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',      -- 瀏覽器 · 系統
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_person ON push_subscriptions (participant_id);
