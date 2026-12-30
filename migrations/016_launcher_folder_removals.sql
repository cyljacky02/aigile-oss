ALTER TABLE launcher_folders ADD COLUMN generation TEXT COLLATE "C" NOT NULL DEFAULT 'legacy';
CREATE TABLE IF NOT EXISTS launcher_folder_removals (
  rowid BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  id TEXT COLLATE "C" PRIMARY KEY,
  launcher_id TEXT COLLATE "C" NOT NULL,
  folder TEXT COLLATE "C" NOT NULL,
  generation TEXT COLLATE "C" NOT NULL,
  requested_at BIGINT NOT NULL,
  confirmed_ais TEXT COLLATE "C" NOT NULL,
  completed_at BIGINT,
  synced_at BIGINT,
  UNIQUE (launcher_id, folder, generation)
);
CREATE INDEX IF NOT EXISTS idx_launcher_folder_sync ON launcher_folder_removals (launcher_id, synced_at);
ALTER TABLE launcher_jobs ADD COLUMN stop_hash TEXT COLLATE "C";
ALTER TABLE launcher_jobs ADD COLUMN stop_requested_at BIGINT;
