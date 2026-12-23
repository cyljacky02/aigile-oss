-- 對外投遞與收件紀錄；不改既有流程執行表。
CREATE TABLE IF NOT EXISTS flow_deliveries (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  conn_id TEXT,
  conn_name TEXT,
  kind TEXT NOT NULL,
  event TEXT NOT NULL,
  card_seq INTEGER,
  card_key TEXT,
  input TEXT,
  state TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  max_tries INTEGER NOT NULL DEFAULT 1,
  next_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  target_hash TEXT,
  request TEXT,
  response TEXT,
  status INTEGER,
  ms INTEGER,
  error TEXT,
  replayable INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_history ON flow_deliveries (project, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_conn ON flow_deliveries (project, conn_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_due ON flow_deliveries (next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_expiry ON flow_deliveries (created_at);

-- BEGIN SQLITE DELIVERY TRIGGERS
-- 跟著卡片、審查交易排入。直接 SQL、流程自動轉狀態、人工操作都走同一個出口。
CREATE TRIGGER IF NOT EXISTS flow_deliver_card_created AFTER INSERT ON cards BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, NEW.seq,
    json_object('title', NEW.title, 'status', NEW.status, 'ownerId', NEW.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.created_at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM app_settings a, json_each(a.value, '$.conns') j, (SELECT 'card.created' AS name) e
  WHERE a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND NEW.type <> '人類紀錄')
      OR NEW.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;

CREATE TRIGGER IF NOT EXISTS flow_deliver_card_updated AFTER UPDATE OF status, owner_id ON cards
WHEN OLD.status IS NOT NEW.status OR OLD.owner_id IS NOT NEW.owner_id
BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, NEW.seq,
    json_object('title', NEW.title, 'status', NEW.status, 'ownerId', NEW.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.updated_at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM app_settings a, json_each(a.value, '$.conns') j, (SELECT 'card.status' AS name WHERE OLD.status IS NOT NEW.status
    UNION ALL SELECT 'card.owner' WHERE OLD.owner_id IS NOT NEW.owner_id
    UNION ALL SELECT 'card.closed' WHERE NEW.status = '已完成' AND OLD.status IS NOT NEW.status) e
  WHERE a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND NEW.type <> '人類紀錄')
      OR NEW.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;

CREATE TRIGGER IF NOT EXISTS flow_deliver_review AFTER INSERT ON card_reviews
WHEN NEW.ev IN ('request', 'pass', 'changes')
BEGIN
  INSERT INTO flow_deliveries (id, project, conn_id, conn_name, kind, event, card_seq, input, state, max_tries, next_at, created_at, updated_at)
  SELECT 'dlv_' || lower(hex(randomblob(16))), NEW.project, json_extract(j.value, '$.id'),
    json_extract(j.value, '$.name'), 'event', e.name, c.seq,
    json_object('title', c.title, 'status', c.status, 'ownerId', c.owner_id, 'endpoint', json_extract(j.value, '$.urlEnc'), 'at', NEW.at),
    'queued', 1 + coalesce(json_extract(j.value, '$.retry'), 2), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER)
  FROM cards c, app_settings a, json_each(a.value, '$.conns') j, (SELECT 'review.' || NEW.ev AS name) e
  WHERE c.seq = NEW.card_seq AND c.project = NEW.project AND a.key = 'flowExt:' || NEW.project AND json_extract(a.value, '$.on') = 1
    AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'restore_state')
    AND coalesce(json_extract(j.value, '$.enabled'), 1) = 1
    AND coalesce(json_extract(j.value, '$.kind'), 'notify') <> 'act'
    AND e.name IN (SELECT value FROM json_each(j.value, '$.subscriptions'))
    AND ((coalesce(json_array_length(j.value, '$.cardTypes'), 0) = 0 AND c.type <> '人類紀錄')
      OR c.type IN (SELECT value FROM json_each(j.value, '$.cardTypes')));
END;
-- END SQLITE DELIVERY TRIGGERS
