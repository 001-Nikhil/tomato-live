-- Up Migration

CREATE TABLE dispatch_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL UNIQUE
        REFERENCES orders(id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ENQUEUED')),
    available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    enqueued_at TIMESTAMPTZ
);

CREATE INDEX dispatch_outbox_pending_idx
ON dispatch_outbox(available_at, created_at)
WHERE status = 'PENDING';

-- Down Migration

DROP TABLE IF EXISTS dispatch_outbox;
