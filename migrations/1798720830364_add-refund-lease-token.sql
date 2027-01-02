-- Up Migration

ALTER TABLE refunds
    ADD COLUMN lease_token UUID;

CREATE INDEX refunds_lease_token_idx
    ON refunds (lease_token)
    WHERE lease_token IS NOT NULL;


-- Down Migration

DROP INDEX IF EXISTS refunds_lease_token_idx;

ALTER TABLE refunds
    DROP COLUMN IF EXISTS lease_token;