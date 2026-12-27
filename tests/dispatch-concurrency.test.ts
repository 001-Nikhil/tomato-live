
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

if (!process.env.TEST_DATABASE_URL) {
  throw new Error("TEST_DATABASE_URL is missing from .env");
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL ?? "redis://localhost:6380/1";
process.env.NODE_ENV = "test";
process.env.EVAL_ENABLED = "true";
process.env.JWT_SECRET =
  "tomato-live-test-jwt-secret-at-least-32-characters";
process.env.WEBHOOK_SECRET =
  "tomato-live-test-webhook-secret-at-least-32-characters";

const { buildApp } = await import("../src/app.js");
const { pool } = await import("../src/common/database.js");
const { redis, checkRedisConnection } = await import("../src/common/redis.js");
const { dispatchOrder, expireOffer } =
  await import("../src/dispatch/engine.js");
const { dispatchQueue, closeDispatchQueue } =
  await import("../src/dispatch/queue.js");

const app = await buildApp({ logger: false });

interface Fixture {
  customerId: string;
  restaurantUserId: string;
  restaurantId: string;
  riderUserId: string;
  riderId: string;
  riderToken: string;
  orderIds: string[];
}

const createFixture = async (
  capacity: number,
  orderCount: number,
): Promise<Fixture> => {
  await checkRedisConnection();
  const client = await pool.connect();

  let customerId = "";
  let restaurantUserId = "";
  let restaurantId = "";
  let riderUserId = "";
  let riderId = "";
  let riderToken = "";
  const orderIds: string[] = [];

  try {
    await client.query("BEGIN");

    const customerResult = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role)
       VALUES ($1, $2, 'customer')
       RETURNING id`,
      [`dispatch-customer-${randomUUID()}@test.local`, "test-hash"],
    );

    const restaurantUserResult = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role)
       VALUES ($1, $2, 'restaurant')
       RETURNING id`,
      [`dispatch-restaurant-${randomUUID()}@test.local`, "test-hash"],
    );

    const riderUserResult = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role)
       VALUES ($1, $2, 'rider')
       RETURNING id`,
      [`dispatch-rider-${randomUUID()}@test.local`, "test-hash"],
    );

    customerId = customerResult.rows[0]!.id;
    restaurantUserId = restaurantUserResult.rows[0]!.id;
    riderUserId = riderUserResult.rows[0]!.id;

    const restaurantResult = await client.query<{ id: string }>(
      `INSERT INTO restaurants (
         user_id, name, address, latitude, longitude
       )
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        restaurantUserId,
        "Dispatch Concurrency Test Restaurant",
        "Test address",
        -35.1234,
        -120.5678,
      ],
    );

    restaurantId = restaurantResult.rows[0]!.id;

    const riderResult = await client.query<{ id: string }>(
      `INSERT INTO riders (
         user_id, capacity, online, last_seen_at
       )
       VALUES ($1, $2, TRUE, NOW())
       RETURNING id`,
      [riderUserId, capacity],
    );

    riderId = riderResult.rows[0]!.id;

    riderToken = app.jwt.sign(
      { role: "rider" },
      { sub: riderUserId, expiresIn: "1h" },
    );

    for (let i = 0; i < orderCount; i += 1) {
      const orderResult = await client.query<{ id: string }>(
        `INSERT INTO orders (
           customer_id,
           restaurant_id,
           status,
           payment_status,
           total,
           items,
           dest_lat,
           dest_lng
         )
         VALUES ($1, $2, 'READY', 'PAID', 100, '[]'::jsonb, $3, $4)
         RETURNING id`,
        [customerId, restaurantId, 25.6093, 85.1376],
      );

      orderIds.push(orderResult.rows[0]!.id);
    }

    await client.query("COMMIT");

    await redis.geoadd(
      "riders:locations",
      -120.5678,
      -35.1234,
      riderId,
    );

    return {
      customerId,
      restaurantUserId,
      restaurantId,
      riderUserId,
      riderId,
      riderToken,
      orderIds,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
};

const cleanupFixture = async (fixture: Fixture): Promise<void> => {
  const offers = await pool.query<{ id: string }>(
    `SELECT id FROM offers WHERE order_id = ANY($1::uuid[])`,
    [fixture.orderIds],
  );

  for (const offer of offers.rows) {
    const job = await dispatchQueue.getJob(`expire-${offer.id}`);
    if (job) {
      await job.remove();
    }
  }

  await pool.query(
    "DELETE FROM orders WHERE id = ANY($1::uuid[])",
    [fixture.orderIds],
  );

  await redis.zrem("riders:locations", fixture.riderId);

  await pool.query("DELETE FROM riders WHERE id = $1", [
    fixture.riderId,
  ]);

  await pool.query("DELETE FROM restaurants WHERE id = $1", [
    fixture.restaurantId,
  ]);

  await pool.query(
    "DELETE FROM users WHERE id = ANY($1::uuid[])",
    [[
      fixture.customerId,
      fixture.restaurantUserId,
      fixture.riderUserId,
    ]],
  );
};

after(async () => {
  await app.close();
  await closeDispatchQueue();
  await pool.end();
  redis.disconnect();
});

test(
  "50 simultaneous accept requests produce exactly one winner",
  async () => {
    const fixture = await createFixture(2, 1);
    const orderId = fixture.orderIds[0]!;
    const offerId = randomUUID();

    try {
      await pool.query(
        `UPDATE riders SET reserved_load = 1 WHERE id = $1`,
        [fixture.riderId],
      );

      await pool.query(
        `INSERT INTO offers (
           id, order_id, rider_id, status, expires_at
         )
         VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '30 seconds')`,
        [offerId, orderId, fixture.riderId],
      );

      const responses = await Promise.all(
        Array.from({ length: 50 }, () =>
          app.inject({
            method: "POST",
            url: `/api/riders/${fixture.riderId}/offers/${offerId}/accept`,
            headers: {
              authorization: `Bearer ${fixture.riderToken}`,
            },
          }),
        ),
      );

      const winners = responses.filter(
        (response) => response.statusCode === 200,
      );

      assert.equal(
        winners.length,
        1,
        `Expected one winner; received ${winners.length}. Responses: ${
          responses.map((response) => response.statusCode).join(", ")
        }`,
      );

      assert.ok(
        responses.every((response) =>
          [200, 409].includes(response.statusCode),
        ),
        responses
          .filter((response) => ![200, 409].includes(response.statusCode))
          .map((response) => response.body)
          .join("\n"),
      );

      const state = await pool.query<{
        status: string;
        rider_id: string | null;
      }>(
        "SELECT offers.status, orders.rider_id FROM offers JOIN orders ON orders.id = offers.order_id WHERE offers.id = $1",
        [offerId],
      );

      assert.equal(state.rows[0]?.status, "ACCEPTED");
      assert.equal(state.rows[0]?.rider_id, fixture.riderId);

      const capacity = await pool.query<{
        active_load: number;
        reserved_load: number;
      }>(
        "SELECT active_load, reserved_load FROM riders WHERE id = $1",
        [fixture.riderId],
      );

      assert.equal(capacity.rows[0]?.active_load, 1);
      assert.equal(capacity.rows[0]?.reserved_load, 0);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "two orders competing for one rider slot create only one reservation",
  async () => {
    const fixture = await createFixture(1, 2);

    try {
      await Promise.all(
        fixture.orderIds.map((orderId) => dispatchOrder(orderId)),
      );

      const offers = await pool.query<{
        order_id: string;
        status: string;
      }>(
        `SELECT order_id, status
         FROM offers
         WHERE order_id = ANY($1::uuid[])
           AND status = 'PENDING'`,
        [fixture.orderIds],
      );

      assert.equal(
        offers.rowCount,
        1,
        `Expected one pending offer, got ${offers.rowCount}`,
      );

      const capacity = await pool.query<{
        active_load: number;
        reserved_load: number;
        capacity: number;
      }>(
        `SELECT active_load, reserved_load, capacity
         FROM riders WHERE id = $1`,
        [fixture.riderId],
      );

      assert.equal(capacity.rows[0]?.active_load, 0);
      assert.equal(capacity.rows[0]?.reserved_load, 1);
      assert.equal(
        capacity.rows[0]!.active_load +
          capacity.rows[0]!.reserved_load <=
          capacity.rows[0]!.capacity,
        true,
      );
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "accepting an expired offer releases its reservation without assignment",
  async () => {
    const fixture = await createFixture(1, 1);
    const orderId = fixture.orderIds[0]!;
    const offerId = randomUUID();

    try {
      await pool.query(
        "UPDATE riders SET reserved_load = 1 WHERE id = $1",
        [fixture.riderId],
      );

      await pool.query(
        `INSERT INTO offers (
           id, order_id, rider_id, status, expires_at
         )
         VALUES ($1, $2, $3, 'PENDING', NOW() - INTERVAL '5 seconds')`,
        [offerId, orderId, fixture.riderId],
      );

      const response = await app.inject({
        method: "POST",
        url: `/api/riders/${fixture.riderId}/offers/${offerId}/accept`,
        headers: {
          authorization: `Bearer ${fixture.riderToken}`,
        },
      });

      assert.equal(response.statusCode, 410, response.body);
      assert.equal(
        response.json().error.code,
        "OFFER_EXPIRED",
      );

      const offer = await pool.query<{ status: string }>(
        "SELECT status FROM offers WHERE id = $1",
        [offerId],
      );

      assert.equal(offer.rows[0]?.status, "EXPIRED");

      const riderState = await pool.query<{
        active_load: number;
        reserved_load: number;
      }>(
        "SELECT active_load, reserved_load FROM riders WHERE id = $1",
        [fixture.riderId],
      );

      assert.equal(riderState.rows[0]?.active_load, 0);
      assert.equal(riderState.rows[0]?.reserved_load, 0);

      const order = await pool.query<{ rider_id: string | null }>(
        "SELECT rider_id FROM orders WHERE id = $1",
        [orderId],
      );

      assert.equal(order.rows[0]?.rider_id, null);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "expired offer can be retried with the same rider without duplicating attempts or reservations",
  async () => {
    const fixture = await createFixture(2, 1);
    const orderId = fixture.orderIds[0]!;

    try {
      await dispatchOrder(orderId);

      const firstOfferResult = await pool.query<{ id: string }>(
        `SELECT id FROM offers
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );

      assert.equal(firstOfferResult.rowCount, 1);

      const firstOfferId = firstOfferResult.rows[0]!.id;

      await pool.query(
        `UPDATE offers
         SET expires_at = NOW() - INTERVAL '1 second'
         WHERE id = $1`,
        [firstOfferId],
      );

      await expireOffer(firstOfferId);

      const expiredState = await pool.query<{
        status: string;
        reserved_load: number;
      }>(
        `SELECT da.status, r.reserved_load
         FROM dispatch_attempts da
         JOIN riders r ON r.id = da.rider_id
         WHERE da.order_id = $1 AND da.rider_id = $2`,
        [orderId, fixture.riderId],
      );

      assert.equal(expiredState.rows[0]?.status, "EXPIRED");
      assert.equal(expiredState.rows[0]?.reserved_load, 0);

      await dispatchOrder(orderId);

      const offers = await pool.query<{
        id: string;
        status: string;
      }>(
        `SELECT id, status
         FROM offers
         WHERE order_id = $1`,
        [orderId],
      );

      assert.equal(offers.rowCount, 2);

      const expiredOffer = offers.rows.find(
        (offer) => offer.id === firstOfferId,
      );

      const replacementOffer = offers.rows.find(
        (offer) => offer.status === "PENDING",
      );

      assert.equal(expiredOffer?.status, "EXPIRED");
      assert.ok(replacementOffer);
      assert.notEqual(expiredOffer?.id, replacementOffer.id);

      const attempts = await pool.query<{
        count: string;
        status: string;
        offer_id: string;
      }>(
        `SELECT COUNT(*)::text AS count,
                MAX(status) AS status,
                MAX(offer_id::text) AS offer_id
         FROM dispatch_attempts
         WHERE order_id = $1 AND rider_id = $2`,
        [orderId, fixture.riderId],
      );

      assert.equal(Number(attempts.rows[0]?.count), 1);
      assert.equal(attempts.rows[0]?.status, "OFFERED");
      assert.equal(
        attempts.rows[0]?.offer_id,
        replacementOffer.id,
      );

      const capacity = await pool.query<{
        active_load: number;
        reserved_load: number;
      }>(
        `SELECT active_load, reserved_load
         FROM riders WHERE id = $1`,
        [fixture.riderId],
      );

      assert.equal(capacity.rows[0]?.active_load, 0);
      assert.equal(capacity.rows[0]?.reserved_load, 1);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "duplicate dispatch execution creates one offer and one reservation",
  async () => {
    const fixture = await createFixture(2, 1);
    const orderId = fixture.orderIds[0]!;

    try {
      await Promise.all([
        dispatchOrder(orderId),
        dispatchOrder(orderId),
      ]);

      const offers = await pool.query<{ id: string }>(
        `SELECT id FROM offers
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );

      assert.equal(
        offers.rowCount,
        1,
        `Expected one pending offer, got ${offers.rowCount}`,
      );

      const attempts = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM dispatch_attempts
         WHERE order_id = $1`,
        [orderId],
      );

      assert.equal(Number(attempts.rows[0]?.count), 1);

      const capacity = await pool.query<{
        active_load: number;
        reserved_load: number;
      }>(
        "SELECT active_load, reserved_load FROM riders WHERE id = $1",
        [fixture.riderId],
      );

      assert.equal(capacity.rows[0]?.active_load, 0);
      assert.equal(capacity.rows[0]?.reserved_load, 1);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);