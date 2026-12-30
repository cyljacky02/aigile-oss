CREATE TABLE IF NOT EXISTS launchers (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  owner_id TEXT COLLATE "C" NOT NULL,
  name TEXT COLLATE "C" NOT NULL DEFAULT '',
  platform TEXT COLLATE "C" NOT NULL DEFAULT '',
  token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL DEFAULT 0,
  revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_launchers_owner ON launchers (owner_id, revoked_at);
CREATE TABLE IF NOT EXISTS launcher_pair_codes (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  code TEXT COLLATE "C" PRIMARY KEY,
  owner_id TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  ai_id TEXT COLLATE "C",
  tool TEXT COLLATE "C",
  browser_hash TEXT COLLATE "C",
  used_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_launcher_browser_hash ON launcher_pair_codes(browser_hash) WHERE browser_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS launcher_regs (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  launcher_id TEXT COLLATE "C" NOT NULL,
  ai_id TEXT COLLATE "C" NOT NULL,
  agent TEXT COLLATE "C" NOT NULL,
  folder TEXT COLLATE "C" NOT NULL,
  tool TEXT COLLATE "C" NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (launcher_id, ai_id)
);
CREATE INDEX IF NOT EXISTS idx_launcher_regs_ai ON launcher_regs (ai_id);
CREATE TABLE IF NOT EXISTS launcher_jobs (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  owner_id TEXT COLLATE "C" NOT NULL,
  ai_id TEXT COLLATE "C" NOT NULL,
  launcher_id TEXT COLLATE "C" NOT NULL,
  agent TEXT COLLATE "C" NOT NULL,
  folder TEXT COLLATE "C" NOT NULL DEFAULT '',
  tool TEXT COLLATE "C" NOT NULL DEFAULT '',
  status TEXT COLLATE "C" NOT NULL,
  detail TEXT COLLATE "C" NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  window_closed_at BIGINT,
  setup_claimed_at BIGINT,
  finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_launcher_jobs_owner ON launcher_jobs (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_launcher_jobs_launcher ON launcher_jobs (launcher_id, status, created_at);
CREATE TABLE IF NOT EXISTS launcher_pair_failures (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  ip_key TEXT COLLATE "C" NOT NULL,
  failed_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launcher_pair_failure_time ON launcher_pair_failures(failed_at);
CREATE INDEX IF NOT EXISTS idx_launcher_pair_failure_ip ON launcher_pair_failures(ip_key, failed_at);
CREATE TABLE IF NOT EXISTS launcher_browser_requests (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  code_hash TEXT COLLATE "C" PRIMARY KEY,
  secret_hash TEXT COLLATE "C" NOT NULL UNIQUE,
  name TEXT COLLATE "C" NOT NULL,
  platform TEXT COLLATE "C" NOT NULL,
  ip TEXT COLLATE "C" NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_launcher_browser_created ON launcher_browser_requests(created_at);
CREATE TABLE IF NOT EXISTS launcher_folders (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  launcher_id TEXT COLLATE "C" NOT NULL,
  folder TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY (launcher_id, folder)
);
CREATE TABLE IF NOT EXISTS launcher_pair_workspaces (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  secret_hash TEXT COLLATE "C" PRIMARY KEY,
  returning_id TEXT COLLATE "C",
  folder TEXT COLLATE "C" NOT NULL,
  expires_at BIGINT NOT NULL
);
