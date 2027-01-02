
-- Up Migration

ALTER TABLE dispatch_outbox
    ADD COLUMN lease_token UUID,
    ADD COLUMN lease_expires_at TIMESTAMPTZ,
    ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
        CHECK (attempt_count >= 0),
    ADD COLUMN last_error TEXT;

CREATE INDEX dispatch_outbox_expired_lease_idx
    ON dispatch_outbox (lease_expires_at)
    WHERE status = 'PENDING'
      AND lease_expires_at IS NOT NULL;

-- Down Migration

DROP INDEX IF EXISTS dispatch_outbox_expired_lease_idx;

ALTER TABLE dispatch_outbox
    DROP COLUMN IF EXISTS last_error,
    DROP COLUMN IF EXISTS attempt_count,
    DROP COLUMN IF EXISTS lease_expires_at,
    DROP COLUMN IF EXISTS lease_token;