ALTER TABLE orders
ADD COLUMN delay_reason VARCHAR(40)
CHECK (
  delay_reason IS NULL OR delay_reason IN (
    'rider_far',
    'restaurant_slow',
    'no_rider_available',
    'payment_pending',
    'rider_idle_offline',
    'other'
  )
);

CREATE INDEX orders_delay_reason_idx
ON orders(delay_reason)
WHERE delay_reason IS NOT NULL;