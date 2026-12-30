-- 對外投遞與收件紀錄；不改既有流程執行表。
CREATE TABLE IF NOT EXISTS flow_deliveries (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  project TEXT COLLATE "C" NOT NULL,
  conn_id TEXT COLLATE "C",
  conn_name TEXT COLLATE "C",
  kind TEXT COLLATE "C" NOT NULL,
  event TEXT COLLATE "C" NOT NULL,
  card_seq BIGINT,
  card_key TEXT COLLATE "C",
  input TEXT COLLATE "C",
  state TEXT COLLATE "C" NOT NULL,
  tries BIGINT NOT NULL DEFAULT 0,
  max_tries BIGINT NOT NULL DEFAULT 1,
  next_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  target_hash TEXT COLLATE "C",
  request TEXT COLLATE "C",
  response TEXT COLLATE "C",
  status BIGINT,
  ms BIGINT,
  error TEXT COLLATE "C",
  replayable BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_history ON flow_deliveries (project, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_conn ON flow_deliveries (project, conn_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_due ON flow_deliveries (next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_flow_deliveries_expiry ON flow_deliveries (created_at);
