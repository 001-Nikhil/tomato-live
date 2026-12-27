-- Up Migration

CREATE TABLE dispatch_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    rider_id UUID NOT NULL REFERENCES riders(id),
    offer_id UUID REFERENCES offers(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'OFFERED'
        CHECK (status IN ('OFFERED', 'EXPIRED', 'ACCEPTED', 'CANCELLED')),
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT dispatch_attempts_order_rider_unique
        UNIQUE (order_id, rider_id)
);

CREATE INDEX dispatch_attempts_order_idx
ON dispatch_attempts(order_id, attempted_at);

-- Down Migration

DROP TABLE IF EXISTS dispatch_attempts;
