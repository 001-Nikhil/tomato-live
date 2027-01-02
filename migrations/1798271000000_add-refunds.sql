-- Up Migration

CREATE TABLE refunds (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL
        REFERENCES orders(id),

    amount NUMERIC(12, 2) NOT NULL
        CHECK (amount > 0),

    status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
        CHECK (
            status IN (
                'PENDING',
                'PROCESSING',
                'SUCCEEDED',
                'FAILED',
                'REQUIRES_MANUAL_REVIEW'
            )
        ),

    provider VARCHAR(50) NOT NULL DEFAULT 'none',

    provider_ref VARCHAR(255),

    failure_reason TEXT,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    completed_at TIMESTAMPTZ,

    CONSTRAINT refunds_one_per_order UNIQUE (order_id)
);

CREATE INDEX refunds_status_created_idx
    ON refunds(status, created_at)
    WHERE status IN ('PENDING', 'PROCESSING', 'REQUIRES_MANUAL_REVIEW');

-- Down Migration

DROP TABLE IF EXISTS refunds;