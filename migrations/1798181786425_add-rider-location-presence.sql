-- Up Migration

ALTER TABLE riders
ADD COLUMN online BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE riders
ADD COLUMN last_seen_at TIMESTAMPTZ;

CREATE INDEX riders_online_last_seen_idx
ON riders (last_seen_at)
WHERE online = TRUE;

-- Down Migration

DROP INDEX IF EXISTS riders_online_last_seen_idx;

ALTER TABLE riders
DROP COLUMN IF EXISTS last_seen_at;

ALTER TABLE riders
DROP COLUMN IF EXISTS online;