ALTER TABLE launcher_jobs ADD COLUMN wrap_requested_at BIGINT;
ALTER TABLE launcher_jobs ADD COLUMN wrap_started_at BIGINT;
ALTER TABLE launcher_jobs ADD COLUMN wrap_until BIGINT;
ALTER TABLE launcher_jobs ADD COLUMN wrap_done_at BIGINT;
ALTER TABLE launcher_jobs ADD COLUMN wrap_saved BIGINT;
