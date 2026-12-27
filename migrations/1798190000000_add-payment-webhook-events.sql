
-- Up Migration

CREATE TABLE payment_webhook_events (
    event_id VARCHAR(255) PRIMARY KEY,

    payload_hash CHAR(64) NOT NULL,

    event_type VARCHAR(50) NOT NULL
        CHECK (
            event_type IN (
                'payment.succeeded',
                'payment.failed'
            )
        ),

    order_id UUID NOT NULL
        REFERENCES orders(id),

    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX payment_webhook_events_order_idx
    ON payment_webhook_events(order_id, received_at DESC);

-- Down Migration

DROP TABLE IF EXISTS payment_webhook_events;
