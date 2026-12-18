-- A refused secretary callback waits for a growing backoff before it is due again,
-- so writes and scans in the meantime neither re-post it nor use up its attempts.
ALTER TABLE secretary_deliveries ADD COLUMN retry_at TEXT;
-- The latest outcome of contacting the connection's ChatGPT callback (a verification
-- challenge or a delivery), so My AI can say whether event tracking is ready and why not.
ALTER TABLE chatgpt_grants ADD COLUMN callback_check TEXT;
