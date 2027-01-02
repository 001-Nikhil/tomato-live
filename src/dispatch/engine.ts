import { pool } from "../common/database.js";
import { redis, checkRedisConnection } from "../common/redis.js";
import { dispatchQueue } from "./queue.js";
import { refreshOrderDelayReason } from "../support/service.js";

const SEARCH_RADIUS_KM = 5;
const MAX_CANDIDATES = 50;

interface DispatchOrder {
  id: string;
  status: string;
  rider_id: string | null;
  latitude: number | null;
  longitude: number | null;
}

interface GeoCandidate {
  id: string;
  distance: number;
}

interface RiderCandidate {
  id: string;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
}

const getNearbyRiders = async (
  latitude: number,
  longitude: number,
): Promise<GeoCandidate[]> => {
  await checkRedisConnection();

  const result = await redis.call(
    "GEOSEARCH",
    "riders:locations",
    "FROMLONLAT",
    String(longitude),
    String(latitude),
    "BYRADIUS",
    String(SEARCH_RADIUS_KM),
    "km",
    "WITHDIST",
    "ASC",
  ) as Array<[string, string]>;

  return result.map(([id, distance]) => ({
    id,
    distance: Number(distance),
  }));
};

export const dispatchOrder = async (orderId: string): Promise<void> => {
  const orderResult = await pool.query<DispatchOrder>(
    `SELECT o.id, o.status, o.rider_id,
            r.latitude, r.longitude
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  const order = orderResult.rows[0];

  if (
    !order ||
    order.status !== "READY" ||
    order.rider_id !== null ||
    order.latitude === null ||
    order.longitude === null
  ) {
    return;
  }

  const nearby = await getNearbyRiders(
    order.latitude,
    order.longitude,
  );

  if (nearby.length === 0) {
    await refreshOrderDelayReason(orderId);
    return;
  }

  const nearbyIds = nearby.map((rider) => rider.id);


  const eligibleResult = await pool.query<RiderCandidate>(
    `SELECT r.id
     FROM riders r
     WHERE r.id = ANY($1::uuid[])
       AND r.is_active = TRUE
       AND r.online = TRUE
       AND r.last_seen_at >= NOW() - INTERVAL '60 seconds'
       AND r.active_load + r.reserved_load < r.capacity
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_attempts da
         WHERE da.order_id = $2
           AND da.rider_id = r.id
           AND da.status IN ('OFFERED', 'ACCEPTED')
       )`,
    [nearbyIds, orderId],
  );


  const eligibleIds = new Set(
    eligibleResult.rows.map((rider) => rider.id),
  );

  const candidates = nearby
    .filter((rider) => eligibleIds.has(rider.id))
    .slice(0, MAX_CANDIDATES);

  for (const candidate of candidates) {
    const client = await pool.connect();
    let transactionCommitted = false;

    try {
      await client.query("BEGIN");

      const lockedOrderResult = await client.query<DispatchOrder>(
        `SELECT o.id, o.status, o.rider_id,
                r.latitude, r.longitude
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
         FOR UPDATE OF o`,
        [orderId],
      );

      const lockedOrder = lockedOrderResult.rows[0];

      if (
        !lockedOrder ||
        lockedOrder.status !== "READY" ||
        lockedOrder.rider_id !== null
      ) {
        await client.query("ROLLBACK");
        return;
      }

      const pendingResult = await client.query(
        `SELECT id FROM offers
         WHERE order_id = $1 AND status = 'PENDING'
         LIMIT 1`,
        [orderId],
      );

      if (pendingResult.rowCount) {
        await client.query("ROLLBACK");
        return;
      }

      await client.query(
        `SELECT id FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [candidate.id],
      );

      const reservation = await client.query(
        `UPDATE riders
         SET reserved_load = reserved_load + 1
         WHERE id = $1
           AND is_active = TRUE
           AND online = TRUE
           AND last_seen_at >= NOW() - INTERVAL '60 seconds'
           AND active_load + reserved_load < capacity
         RETURNING id`,
        [candidate.id],
      );

      if (reservation.rowCount !== 1) {
        await client.query("ROLLBACK");
        continue;
      }

      const offerResult = await client.query<OfferRow>(
        `INSERT INTO offers (
           order_id,
           rider_id,
           status,
           expires_at
         )
         VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id, order_id, rider_id`,
        [orderId, candidate.id],
      );

      const offer = offerResult.rows[0];

      if (!offer) {
        throw new Error("Offer creation returned no row");
      }


      const attemptResult = await client.query<{ id: string }>(
        `INSERT INTO dispatch_attempts (
           order_id,
           rider_id,
           offer_id,
           status,
           attempted_at,
           updated_at
         )
         VALUES ($1, $2, $3, 'OFFERED', NOW(), NOW())
         ON CONFLICT (order_id, rider_id)
         DO UPDATE SET
           offer_id = EXCLUDED.offer_id,
           status = 'OFFERED',
           attempted_at = NOW(),
           updated_at = NOW()
         WHERE dispatch_attempts.status IN ('EXPIRED', 'CANCELLED')
         RETURNING id`,
        [orderId, candidate.id, offer.id],
      );


      if (attemptResult.rowCount !== 1) {
        await client.query("ROLLBACK");
        continue;
      }


      await client.query("COMMIT");
      transactionCommitted = true;

      await dispatchQueue.add(
        "expire-offer",
        { offerId: offer.id },
        {
          delay: 30_000,
          jobId: `expire-${offer.id}`,
        },
      );

      await refreshOrderDelayReason(orderId);
      return;
    } catch (error) {
        if (!transactionCommitted) {
          await client.query("ROLLBACK").catch(() => undefined);
        }

        const databaseError = error as { code?: string };

        if (!transactionCommitted && databaseError.code === "23505") {
          continue;
        }

        throw error;
      } finally {
      client.release();
    }
  }

  await refreshOrderDelayReason(orderId);
  return;
};

export const enqueueUndispatchedReadyOrders = async (): Promise<void> => {
  const result = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM offers f
         WHERE f.order_id = o.id
           AND f.status = 'PENDING'
       )
     ORDER BY o.created_at
     LIMIT 100`,
  );

  const timeBucket = Math.floor(Date.now() / 15_000);

  for (const order of result.rows) {
    await dispatchQueue.add(
      "dispatch-order",
      { orderId: order.id },
      {
        jobId: `dispatch-sweep-${order.id}-${timeBucket}`,
      },
    );
  }
};

export const expireOffer = async (offerId: string): Promise<void> => {
  const lookup = await pool.query<{ order_id: string }>(
    "SELECT order_id FROM offers WHERE id = $1",
    [offerId],
  );

  const orderId = lookup.rows[0]?.order_id;

  if (!orderId) return;

  const client = await pool.connect();
  let transactionCommitted = false;

  try {
    await client.query("BEGIN");

    await client.query(
      "SELECT id FROM orders WHERE id = $1 FOR UPDATE",
      [orderId],
    );

    const offerResult = await client.query<OfferRow>(
      `SELECT id, order_id, rider_id
       FROM offers
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()
       FOR UPDATE`,
      [offerId],
    );

    const offer = offerResult.rows[0];

    if (!offer) {
      await client.query("ROLLBACK");
      return;
    }

    await client.query(
      `UPDATE offers
       SET status = 'EXPIRED'
       WHERE id = $1`,
      [offerId],
    );

    await client.query(
      `UPDATE riders
       SET reserved_load = GREATEST(reserved_load - 1, 0)
       WHERE id = $1`,
      [offer.rider_id],
    );

    await client.query(
      `UPDATE dispatch_attempts
       SET status = 'EXPIRED',
           updated_at = NOW()
       WHERE offer_id = $1`,
      [offerId],
    );

    await client.query("COMMIT");
    transactionCommitted = true;
    await refreshOrderDelayReason(orderId);
  } catch (error) {
    if (!transactionCommitted) {
      await client.query("ROLLBACK").catch(() => undefined);
    }

    throw error;
  } finally {
    client.release();
  }

};

export const expireOverdueOffers = async (): Promise<void> => {
  const result = await pool.query<{ id: string }>(
    `SELECT id
     FROM offers
     WHERE status = 'PENDING'
       AND expires_at <= NOW()
     ORDER BY expires_at
     LIMIT 50`,
  );

  const failures: unknown[] = [];

  for (const offer of result.rows) {
    try {
      await expireOffer(offer.id);
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `Failed to expire ${failures.length} overdue offer(s)`,
    );
  }
};
