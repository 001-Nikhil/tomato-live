-- Up Migration

ALTER TABLE riders
ADD COLUMN reserved_load INTEGER NOT NULL DEFAULT 0;

ALTER TABLE riders
ADD CONSTRAINT riders_reserved_load_nonnegative
CHECK (reserved_load >= 0);

ALTER TABLE riders
ADD CONSTRAINT riders_total_load_within_capacity
CHECK (active_load + reserved_load <= capacity);

CREATE TABLE offers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    rider_id UUID NOT NULL REFERENCES riders(id),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX offers_one_pending_per_order_idx
ON offers(order_id)
WHERE status = 'PENDING';

CREATE INDEX offers_rider_pending_idx
ON offers(rider_id, status, expires_at);

CREATE INDEX offers_pending_expiry_idx
ON offers(expires_at)
WHERE status = 'PENDING';

-- Down Migration

DROP TABLE IF EXISTS offers;
ALTER TABLE riders
DROP CONSTRAINT IF EXISTS riders_total_load_within_capacity,
DROP CONSTRAINT IF EXISTS riders_reserved_load_nonnegative,
DROP COLUMN IF EXISTS reserved_load;
