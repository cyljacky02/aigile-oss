-- A refused secretary callback waits for a growing backoff before it is due again,
-- so writes and scans in the meantime neither re-post it nor use up its attempts.
ALTER TABLE secretary_deliveries ADD COLUMN retry_at TEXT;
