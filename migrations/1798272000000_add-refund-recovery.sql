-- Up Migration

ALTER TABLE refunds
    ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
        CHECK (attempt_count >= 0),
    ADD COLUMN lease_expires_at TIMESTAMPTZ,
    ADD COLUMN next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN last_attempt_at TIMESTAMPTZ;

-- Existing PROCESSING rows have no known lease.
-- Treat them as expired so the recovery logic can inspect them.
UPDATE refunds
SET lease_expires_at = NOW() - INTERVAL '1 second'
WHERE status = 'PROCESSING';

CREATE INDEX refunds_recovery_idx
    ON refunds (next_attempt_at, created_at)
    WHERE status = 'PENDING';

CREATE INDEX refunds_expired_lease_idx
    ON refunds (lease_expires_at)
    WHERE status = 'PROCESSING';

-- Down Migration

DROP INDEX IF EXISTS refunds_expired_lease_idx;
DROP INDEX IF EXISTS refunds_recovery_idx;

ALTER TABLE refunds
    DROP COLUMN IF EXISTS last_attempt_at,
    DROP COLUMN IF EXISTS next_attempt_at,
    DROP COLUMN IF EXISTS lease_expires_at,
    DROP COLUMN IF EXISTS attempt_count;