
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
const { publishPendingDispatches } =
  await import("../src/dispatch/outbox.js");
const {
  updateRiderLocationIfNewer,
} = await import("../src/common/redis.js");
const {
  markRiderOfflineIfVersionMatches,
} = await import("../src/riders/location.js");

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


test(
  "stale Redis GEO members cannot crowd out eligible riders",
  async () => {
    const fixture = await createFixture(2, 1);
    const orderId = fixture.orderIds[0]!;
    const staleRiderIds = Array.from(
      { length: 51 },
      () => randomUUID(),
    );

    try {
      const restaurantLatitude = -35.1234;
      const restaurantLongitude = -120.5678;

      // Move the valid rider approximately 500 metres away.
      await redis.zrem("riders:locations", fixture.riderId);

      await redis.geoadd(
        "riders:locations",
        restaurantLongitude + 0.005,
        restaurantLatitude,
        fixture.riderId,
      );

      // Add 51 stale members closer to the restaurant.
      for (const staleRiderId of staleRiderIds) {
        await redis.geoadd(
          "riders:locations",
          restaurantLongitude,
          restaurantLatitude,
          staleRiderId,
        );
      }

      await dispatchOrder(orderId);

      const offer = await pool.query<{
        rider_id: string;
        status: string;
      }>(
        `SELECT rider_id, status
         FROM offers
         WHERE order_id = $1
           AND status = 'PENDING'`,
        [orderId],
      );

      assert.equal(
        offer.rowCount,
        1,
        "Expected a pending offer despite stale Redis members",
      );

      assert.equal(offer.rows[0]?.rider_id, fixture.riderId);
      assert.equal(offer.rows[0]?.status, "PENDING");

      const rider = await pool.query<{
        reserved_load: number;
      }>(
        "SELECT reserved_load FROM riders WHERE id = $1",
        [fixture.riderId],
      );

      assert.equal(rider.rows[0]?.reserved_load, 1);
    } finally {
      await redis.zrem("riders:locations", ...staleRiderIds);
      await cleanupFixture(fixture);
    }
  },
);

test(
  "outbox publisher enqueues pending dispatches and marks them ENQUEUED",
  async () => {
    const fixture = await createFixture(1, 1);

    try {
      const orderId = fixture.orderIds[0]!;

      await pool.query(
        `INSERT INTO dispatch_outbox (order_id)
         VALUES ($1)`,
        [orderId],
      );

      const enqueued: string[] = [];

      const published = await publishPendingDispatches(
        async (_name, data, _options) => {
          enqueued.push(data.orderId);
        },
      );

      assert.equal(published, 1);
      assert.deepEqual(enqueued, [orderId]);

      const result = await pool.query<{
        status: string;
        lease_token: string | null;
        lease_expires_at: Date | null;
        attempt_count: number;
        enqueued_at: Date | null;
      }>(
        `SELECT status, lease_token, lease_expires_at,
                attempt_count, enqueued_at
         FROM dispatch_outbox
         WHERE order_id = $1`,
        [orderId],
      );

      assert.equal(result.rows[0]?.status, "ENQUEUED");
      assert.equal(result.rows[0]?.lease_token, null);
      assert.equal(result.rows[0]?.lease_expires_at, null);
      assert.equal(result.rows[0]?.attempt_count, 1);
      assert.ok(result.rows[0]?.enqueued_at);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "outbox publisher releases lease and schedules retry after enqueue failure",
  async () => {
    const fixture = await createFixture(1, 1);

    try {
      const orderId = fixture.orderIds[0]!;

      await pool.query(
        `INSERT INTO dispatch_outbox (order_id)
         VALUES ($1)`,
        [orderId],
      );

      await assert.rejects(
        publishPendingDispatches(async () => {
          throw new Error("Simulated Redis failure");
        }),
        AggregateError,
      );

      const result = await pool.query<{
        status: string;
        lease_token: string | null;
        lease_expires_at: Date | null;
        attempt_count: number;
        available_at: Date;
        last_error: string | null;
      }>(
        `SELECT status, lease_token, lease_expires_at,
                attempt_count, available_at, last_error
         FROM dispatch_outbox
         WHERE order_id = $1`,
        [orderId],
      );

      const row = result.rows[0]!;

      assert.equal(row.status, "PENDING");
      assert.equal(row.lease_token, null);
      assert.equal(row.lease_expires_at, null);
      assert.equal(row.attempt_count, 1);
      assert.ok(row.available_at.getTime() > Date.now());
      assert.equal(row.last_error, "Simulated Redis failure");
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "outbox publisher recovers rows with expired leases",
  async () => {
    const fixture = await createFixture(1, 1);

    try {
      const orderId = fixture.orderIds[0]!;

      await pool.query(
        `INSERT INTO dispatch_outbox (
           order_id,
           lease_token,
           lease_expires_at
         )
         VALUES (
           $1,
           $2,
           NOW() - INTERVAL '10 seconds'
         )`,
        [orderId, randomUUID()],
      );

      const enqueued: string[] = [];

      const published = await publishPendingDispatches(
        async (_name, data, _options) => {
          enqueued.push(data.orderId);
        },
      );

      assert.equal(published, 1);
      assert.deepEqual(enqueued, [orderId]);

      const result = await pool.query<{
        status: string;
        lease_token: string | null;
        attempt_count: number;
      }>(
        `SELECT status, lease_token, attempt_count
         FROM dispatch_outbox
         WHERE order_id = $1`,
        [orderId],
      );

      assert.equal(result.rows[0]?.status, "ENQUEUED");
      assert.equal(result.rows[0]?.lease_token, null);
      assert.equal(result.rows[0]?.attempt_count, 1);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "concurrent outbox publishers claim separate rows without losing dispatches",
  async () => {
    const fixture = await createFixture(1, 26);

    try {
      await pool.query(
        `INSERT INTO dispatch_outbox (order_id)
         SELECT unnest($1::uuid[])`,
        [fixture.orderIds],
      );

      const enqueued: string[] = [];

      const fakeQueue = async (
        _name: string,
        data: { orderId: string },
        _options: { jobId: string },
      ): Promise<void> => {
        enqueued.push(data.orderId);
      };

      const results = await Promise.all([
        publishPendingDispatches(fakeQueue),
        publishPendingDispatches(fakeQueue),
        publishPendingDispatches(fakeQueue),
      ]);

      assert.equal(
        results.reduce((total, count) => total + count, 0),
        26,
      );
      assert.equal(enqueued.length, 26);
      assert.equal(new Set(enqueued).size, 26);

      const result = await pool.query<{
        total: number;
        enqueued: number;
        pending: number;
      }>(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (
             WHERE status = 'ENQUEUED'
           )::int AS enqueued,
           COUNT(*) FILTER (
             WHERE status = 'PENDING'
           )::int AS pending
         FROM dispatch_outbox
         WHERE order_id = ANY($1::uuid[])`,
        [fixture.orderIds],
      );

      assert.equal(result.rows[0]?.total, 26);
      assert.equal(result.rows[0]?.enqueued, 26);
      assert.equal(result.rows[0]?.pending, 0);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test(
  "stale outbox publisher cannot overwrite a newer publisher's claim",
  async () => {
    const fixture = await createFixture(1, 1);

    try {
      const orderId = fixture.orderIds[0]!;

      await pool.query(
        `INSERT INTO dispatch_outbox (order_id)
         VALUES ($1)`,
        [orderId],
      );

      let signalFirstClaim!: () => void;
      let releaseFirstPublisher!: () => void;

      const firstClaimStarted = new Promise<void>((resolve) => {
        signalFirstClaim = resolve;
      });

      const firstPublisherGate = new Promise<void>((resolve) => {
        releaseFirstPublisher = resolve;
      });

      const firstPublisher = publishPendingDispatches(
        async () => {
          signalFirstClaim();
          await firstPublisherGate;
        },
      );

      // Wait until publisher A has claimed the row.
      await firstClaimStarted;

      // Simulate publisher A's lease expiring.
      await pool.query(
        `UPDATE dispatch_outbox
         SET lease_expires_at = NOW() - INTERVAL '1 second'
         WHERE order_id = $1`,
        [orderId],
      );

      // Publisher B reclaims and publishes the same row.
      const secondPublished = await publishPendingDispatches(
        async () => undefined,
      );

      assert.equal(secondPublished, 1);

      // Publisher A resumes with its stale lease token.
      releaseFirstPublisher();

      const firstPublished = await firstPublisher;

      assert.equal(
        firstPublished,
        0,
        "Stale publisher must not mark a row owned by another publisher",
      );

      const result = await pool.query<{
        status: string;
        lease_token: string | null;
        lease_expires_at: Date | null;
        attempt_count: number;
      }>(
        `SELECT status, lease_token, lease_expires_at,
                attempt_count
         FROM dispatch_outbox
         WHERE order_id = $1`,
        [orderId],
      );

      assert.equal(result.rows[0]?.status, "ENQUEUED");
      assert.equal(result.rows[0]?.lease_token, null);
      assert.equal(result.rows[0]?.lease_expires_at, null);
      assert.equal(result.rows[0]?.attempt_count, 2);
    } finally {
      await cleanupFixture(fixture);
    }
  },
);

test("older rider location versions cannot overwrite newer Redis locations", async () => {
  await checkRedisConnection();

  const riderId = randomUUID();

  try {
    const first = await updateRiderLocationIfNewer(
      riderId,
      -120.5678,
      -35.1234,
      "10",
    );

    const newer = await updateRiderLocationIfNewer(
      riderId,
      -120.5688,
      -35.1244,
      "12",
    );

    const stale = await updateRiderLocationIfNewer(
      riderId,
      -120.5698,
      -35.1254,
      "11",
    );

    assert.equal(first, true);
    assert.equal(newer, true);
    assert.equal(stale, false);

    const version = await redis.hget(
      "riders:location_versions",
      riderId,
    );

    assert.equal(version, "12");

    const location = await redis.geopos(
      "riders:locations",
      riderId,
    );

    assert.ok(location[0]);
    assert.ok(location[0]![0]);
    assert.ok(location[0]![1]);

    assert.ok(
      Math.abs(Number(location[0]![0]) - -120.5688) < 0.000001,
    );

    assert.ok(
      Math.abs(Number(location[0]![1]) - -35.1244) < 0.000001,
    );
  } finally {
    await redis.zrem("riders:locations", riderId);
    await redis.hdel("riders:location_versions", riderId);
  }
});

test("location failure compensation cannot take a rider offline after a newer heartbeat", async () => {
  const fixture = await createFixture(1, 0);

  try {
    await pool.query(
      `UPDATE riders
       SET online = TRUE,
           location_version = 10
       WHERE id = $1`,
      [fixture.riderId],
    );

    // An older failed request must not mark the rider offline.
    const staleResult = await markRiderOfflineIfVersionMatches(
      fixture.riderId,
      fixture.riderUserId,
      "9",
    );

    assert.equal(staleResult, false);

    const afterStaleFailure = await pool.query<{
      online: boolean;
      location_version: string;
    }>(
      `SELECT online, location_version
       FROM riders
       WHERE id = $1`,
      [fixture.riderId],
    );

    assert.equal(afterStaleFailure.rows[0]?.online, true);
    assert.equal(afterStaleFailure.rows[0]?.location_version, "10");

    // A failure for the current version should mark the rider offline.
    const currentResult = await markRiderOfflineIfVersionMatches(
      fixture.riderId,
      fixture.riderUserId,
      "10",
    );

    assert.equal(currentResult, true);

    const afterCurrentFailure = await pool.query<{
      online: boolean;
    }>(
      `SELECT online
       FROM riders
       WHERE id = $1`,
      [fixture.riderId],
    );

    assert.equal(afterCurrentFailure.rows[0]?.online, false);
  } finally {
    await cleanupFixture(fixture);
  }
});