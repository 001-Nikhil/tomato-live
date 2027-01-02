
-- Up Migration

ALTER TABLE riders
ADD COLUMN location_version BIGINT NOT NULL DEFAULT 0;

-- Down Migration

ALTER TABLE riders
DROP COLUMN IF EXISTS location_version;
