
-- Up Migration

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    customer_id UUID NOT NULL
        REFERENCES users(id),

    restaurant_id UUID NOT NULL
        REFERENCES restaurants(id),

    rider_id UUID
        REFERENCES riders(id),

    status VARCHAR(20) NOT NULL DEFAULT 'PLACED'
        CHECK (
            status IN (
                'PLACED',
                'ACCEPTED',
                'READY',
                'PICKED_UP',
                'DELIVERED',
                'CANCELLED'
            )
        ),

    payment_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (
            payment_status IN (
                'PENDING',
                'PAID',
                'FAILED',
                'REFUNDED'
            )
        ),

    total NUMERIC(12, 2) NOT NULL
        CHECK (total >= 0),

    items JSONB NOT NULL
        CHECK (jsonb_typeof(items) = 'array'),

    dest_lat DOUBLE PRECISION NOT NULL
        CHECK (dest_lat BETWEEN -90 AND 90),

    dest_lng DOUBLE PRECISION NOT NULL
        CHECK (dest_lng BETWEEN -180 AND 180),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX orders_customer_created_idx
    ON orders(customer_id, created_at DESC);

CREATE INDEX orders_restaurant_status_idx
    ON orders(restaurant_id, status);

CREATE INDEX orders_status_created_idx
    ON orders(status, created_at);

CREATE TABLE order_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    order_id UUID NOT NULL
        REFERENCES orders(id) ON DELETE CASCADE,

    type VARCHAR(30) NOT NULL,

    from_status VARCHAR(20)
        CHECK (
            from_status IS NULL OR from_status IN (
                'PLACED',
                'ACCEPTED',
                'READY',
                'PICKED_UP',
                'DELIVERED',
                'CANCELLED'
            )
        ),

    to_status VARCHAR(20) NOT NULL
        CHECK (
            to_status IN (
                'PLACED',
                'ACCEPTED',
                'READY',
                'PICKED_UP',
                'DELIVERED',
                'CANCELLED'
            )
        ),

    meta JSONB NOT NULL DEFAULT '{}'::jsonb,

    at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX order_events_order_at_idx
    ON order_events(order_id, at);

CREATE TABLE idempotency_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    user_id UUID NOT NULL
        REFERENCES users(id),

    key VARCHAR(255) NOT NULL,

    request_hash CHAR(64) NOT NULL,

    order_id UUID NOT NULL
        REFERENCES orders(id) ON DELETE CASCADE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT idempotency_user_key_unique
        UNIQUE (user_id, key)
);

-- Down Migration

DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS order_events;
DROP TABLE IF EXISTS orders;
