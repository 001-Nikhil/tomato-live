
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { pool } from "../common/database.js";
import {
  checkRedisConnection,
  updateRiderLocationIfNewer,
} from "../common/redis.js";
import { requireRoles } from "../auth/guards.js";
import {
  refreshOrderDelayReason,
  refreshRiderDelayReasons,
} from "../support/service.js";
import { publishRiderTrackingUpdate } from "../orders/tracking.js";
import {
  markRiderOfflineIfVersionMatches,
} from "./location.js";

const paramsSchema = z.object({
  id: z.string().uuid(),
}).strict();

const acceptParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
}).strict();

const locationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
}).strict();

const locationBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["lat", "lng"],
  properties: {
    lat: {
      type: "number",
      minimum: -90,
      maximum: 90,
    },
    lng: {
      type: "number",
      minimum: -180,
      maximum: 180,
    },
  },
};

const riderErrorResponseSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "details"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: {},
      },
    },
  },
};

const locationSuccessResponseSchema = {
  type: "object",
  required: ["message", "rider", "location"],
  properties: {
    message: { type: "string" },
    rider: {
      type: "object",
      required: ["id", "online", "last_seen_at"],
      properties: {
        id: { type: "string", format: "uuid" },
        online: { type: "boolean" },
        last_seen_at: {
          type: "string",
          format: "date-time",
        },
      },
    },
    location: {
      type: "object",
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number" },
        lng: { type: "number" },
      },
    },
  },
};

const acceptOfferSuccessResponseSchema = {
  type: "object",
  required: ["message", "order", "offer", "rider"],
  properties: {
    message: { type: "string" },
    order: {
      type: "object",
      required: ["id", "status", "rider_id"],
      properties: {
        id: { type: "string", format: "uuid" },
        status: { type: "string", enum: ["READY"] },
        rider_id: { type: "string", format: "uuid" },
      },
    },
    offer: {
      type: "object",
      required: ["id", "status"],
      properties: {
        id: { type: "string", format: "uuid" },
        status: { type: "string", enum: ["ACCEPTED"] },
      },
    },
    rider: {
      type: "object",
      required: [
        "id",
        "active_load",
        "reserved_load",
        "capacity",
      ],
      properties: {
        id: { type: "string", format: "uuid" },
        active_load: { type: "integer" },
        reserved_load: { type: "integer" },
        capacity: { type: "integer" },
      },
    },
  },
};

const riderOffersResponseSchema = {
  type: "object",
  required: ["offers"],
  properties: {
    offers: {
      type: "array",
      items: {
        type: "object",
        required: [
          "id",
          "order_id",
          "expires_at",
          "created_at",
          "total",
          "items",
          "dest_lat",
          "dest_lng",
          "restaurant_name",
          "restaurant_address",
          "restaurant_lat",
          "restaurant_lng",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          order_id: { type: "string", format: "uuid" },
          expires_at: { type: "string", format: "date-time" },
          created_at: { type: "string", format: "date-time" },
          total: { type: "number" },
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: true,
            },
          },
          dest_lat: { type: "number" },
          dest_lng: { type: "number" },
          restaurant_name: { type: "string" },
          restaurant_address: { type: "string" },
          restaurant_lat: { type: "number" },
          restaurant_lng: { type: "number" },
        },
      },
    },
  },
};

const sendError = (
  reply: import("fastify").FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details: unknown = null,
) => {
  return reply.code(statusCode).send({
    error: { code, message, details },
  });
};

const riderRoutes: FastifyPluginAsync = async (app) => {
  // Update rider's live location.
  app.post(
    "/:id/location",
    {
  schema: {
    tags: ["Riders"],
    summary: "Update rider location",
    description:
      "Update the authenticated rider's live GPS coordinates. The rider ID must belong to the authenticated user. Coordinates are stored in Redis GEO and used for nearby rider discovery and live order tracking.",
    security: [{ bearerAuth: [] }],
    params: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          format: "uuid",
        },
      },
    },
    body: locationBodySchema,
    response: {
      200: locationSuccessResponseSchema,
      400: riderErrorResponseSchema,
      404: riderErrorResponseSchema,
      409: riderErrorResponseSchema,
      503: riderErrorResponseSchema,
    },
  },
  preHandler: requireRoles("rider"),
},
  async (request, reply) => {
    const paramsResult = paramsSchema.safeParse(request.params);

    if (!paramsResult.success) {
      return sendError(
        reply,
        400,
        "INVALID_RIDER_ID",
        "A valid rider ID is required",
        paramsResult.error.issues,
      );
    }

    const bodyResult = locationSchema.safeParse(request.body);

    if (!bodyResult.success) {
      return sendError(
        reply,
        400,
        "INVALID_LOCATION",
        "Location must contain valid latitude and longitude",
        bodyResult.error.issues,
      );
    }

    const riderId = paramsResult.data.id;
    const userId = request.user.sub;
    const { lat, lng } = bodyResult.data;

    const updateResult = await pool.query<{
      id: string;
      online: boolean;
      last_seen_at: Date;
      location_version: string;
    }>(
      `UPDATE riders
      SET online = TRUE,
          last_seen_at = NOW(),
          location_version = location_version + 1,
          updated_at = NOW()
      WHERE id = $1 AND user_id = $2
      RETURNING id, online, last_seen_at, location_version`,
      [riderId, userId],
    );

    const rider = updateResult.rows[0];

    if (!rider) {
      return sendError(
        reply,
        404,
        "RIDER_NOT_FOUND",
        "Rider profile was not found",
      );
    }

    try {
      await checkRedisConnection();

      const locationUpdated = await updateRiderLocationIfNewer(
        riderId,
        lng,
        lat,
        rider.location_version,
      );

      if (!locationUpdated) {
        return sendError(
          reply,
          409,
          "LOCATION_UPDATE_SUPERSEDED",
          "A newer rider location update has already been processed",
        );
      }
        } catch (error) {
      request.log.error(
        error,
        "Failed to update rider location in Redis",
      );

      try {
        await markRiderOfflineIfVersionMatches(
          riderId,
          userId,
          rider.location_version,
        );
      } catch (offlineError) {
        request.log.error(
          offlineError,
          "Failed to mark rider offline after Redis location failure",
        );
      }

      return sendError(
        reply,
        503,
        "LOCATION_SERVICE_UNAVAILABLE",
        "Rider location service is temporarily unavailable",
      );
    }

    await publishRiderTrackingUpdate(riderId, lat, lng);
    await refreshRiderDelayReasons(riderId);

    return reply.code(200).send({
      message: "Rider location updated successfully",
      rider: {
        id: rider.id,
        online: rider.online,
        last_seen_at: rider.last_seen_at,
      },
      location: { lat, lng },
    });
  },
  );

  // List pending, unexpired offers belonging to this rider.
  app.get(
    "/:id/offers",
    {
    schema: {
      tags: ["Riders"],
      summary: "List available delivery offers",
      description:
        "Retrieve pending, unexpired delivery offers belonging to the authenticated rider. Offers are returned in expiry order and include restaurant and delivery location details.",
      security: [{ bearerAuth: [] }],
      params: {
        type: "object",
        required: ["id"],
        properties: {
          id: {
            type: "string",
            format: "uuid",
            description: "Rider profile ID",
          },
        },
      },
      response: {
        200: riderOffersResponseSchema,
        400: riderErrorResponseSchema,
        404: riderErrorResponseSchema,
      },
    },
    preHandler: requireRoles("rider"),
  },
    async (request, reply) => {
      const paramsResult = paramsSchema.safeParse(request.params);

      if (!paramsResult.success) {
        return sendError(
          reply,
          400,
          "INVALID_RIDER_ID",
          "A valid rider ID is required",
          paramsResult.error.issues,
        );
      }

      const riderId = paramsResult.data.id;
      const userId = request.user.sub;

      const riderResult = await pool.query<{ id: string }>(
        `SELECT id
         FROM riders
         WHERE id = $1 AND user_id = $2`,
        [riderId, userId],
      );

      if (riderResult.rowCount !== 1) {
        return sendError(
          reply,
          404,
          "RIDER_NOT_FOUND",
          "Rider profile was not found",
        );
      }

      const result = await pool.query(
        `SELECT
           f.id,
           f.order_id,
           f.expires_at,
           f.created_at,
           o.total,
           o.items,
           o.dest_lat,
           o.dest_lng,
           r.name AS restaurant_name,
           r.address AS restaurant_address,
           r.latitude AS restaurant_lat,
           r.longitude AS restaurant_lng
         FROM offers f
         JOIN orders o ON o.id = f.order_id
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE f.rider_id = $1
           AND f.status = 'PENDING'
           AND f.expires_at > NOW()
           AND o.status = 'READY'
           AND o.rider_id IS NULL
         ORDER BY f.expires_at ASC`,
        [riderId],
      );

      return reply.code(200).send({
        offers: result.rows,
      });
    },
  );

  // Accept an offer using an atomic transaction.
  app.post(
    "/:id/offers/:offerId/accept",
    {
    schema: {
      tags: ["Riders"],
      summary: "Accept a delivery offer",
      description:
        "Accept a pending delivery offer assigned to the authenticated rider. Acceptance is atomic: the order is assigned to one rider and reserved capacity is transferred to active capacity. Offers cannot be accepted after expiry or when the order is no longer available.",
      security: [{ bearerAuth: [] }],
      params: {
        type: "object",
        required: ["id", "offerId"],
        properties: {
          id: {
            type: "string",
            format: "uuid",
            description: "Rider profile ID",
          },
          offerId: {
            type: "string",
            format: "uuid",
            description: "Delivery offer ID",
          },
        },
      },
      response: {
        200: acceptOfferSuccessResponseSchema,
        400: riderErrorResponseSchema,
        404: riderErrorResponseSchema,
        409: riderErrorResponseSchema,
        410: riderErrorResponseSchema,
      },
    },
    preHandler: requireRoles("rider"),
  },
    async (request, reply) => {
      const paramsResult = acceptParamsSchema.safeParse(
        request.params,
      );

      if (!paramsResult.success) {
        return sendError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid rider ID or offer ID",
          paramsResult.error.issues,
        );
      }

      const riderId = paramsResult.data.id;
      const offerId = paramsResult.data.offerId;
      const userId = request.user.sub;

      // Resolve the order ID before beginning the transaction.
      // The actual offer is locked only after its order is locked.
      const lookup = await pool.query<{ order_id: string }>(
        `SELECT order_id
         FROM offers
         WHERE id = $1 AND rider_id = $2`,
        [offerId, riderId],
      );

      const orderId = lookup.rows[0]?.order_id;

      if (!orderId) {
        return sendError(
          reply,
          404,
          "OFFER_NOT_FOUND",
          "Offer was not found for this rider",
        );
      }

      const ownership = await pool.query<{ id: string }>(
        `SELECT id
        FROM riders
        WHERE id = $1 AND user_id = $2`,
        [riderId, userId],
    );

    if (ownership.rowCount !== 1) {
        return sendError(
        reply,
        404,
        "RIDER_NOT_FOUND",
        "Rider profile was not found",
    );
}

      const client = await pool.connect();
      let transactionCommitted = false;

      try {
        await client.query("BEGIN");

        // Lock 1: order.
        const orderResult = await client.query<{
          id: string;
          status: string;
          rider_id: string | null;
        }>(
          `SELECT id, status, rider_id
           FROM orders
           WHERE id = $1
           FOR UPDATE`,
          [orderId],
        );

        const order = orderResult.rows[0];

        if (!order) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            404,
            "ORDER_NOT_FOUND",
            "The associated order was not found",
          );
        }

        // Lock 2: offer.
        const offerResult = await client.query<{
          id: string;
          rider_id: string;
          status: string;
          expires_at: Date;
        }>(
          `SELECT id, rider_id, status, expires_at
           FROM offers
           WHERE id = $1
             AND order_id = $2
             AND rider_id = $3
           FOR UPDATE`,
          [offerId, orderId, riderId],
        );

        const offer = offerResult.rows[0];

        if (!offer) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            404,
            "OFFER_NOT_FOUND",
            "Offer was not found for this rider",
          );
        }

        if (offer.status !== "PENDING") {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            409,
            "OFFER_NOT_PENDING",
            "This offer is no longer available",
          );
        }

        // Handle expiry here as well as in the background worker.
        // This prevents acceptance after the deadline even if the
        // expiry worker has not processed the offer yet.
        const expiryResult = await client.query<{ expired: boolean }>(
          `SELECT expires_at <= NOW() AS expired
           FROM offers
           WHERE id = $1`,
          [offerId],
        );

        if (expiryResult.rows[0]?.expired) {
  await client.query(
    `UPDATE offers
     SET status = 'EXPIRED'
     WHERE id = $1
       AND status = 'PENDING'`,
    [offerId],
  );

  const reservationRelease = await client.query(
    `UPDATE riders
     SET reserved_load = reserved_load - 1,
         updated_at = NOW()
     WHERE id = $1
       AND reserved_load > 0
     RETURNING id`,
    [riderId],
  );

  if (reservationRelease.rowCount !== 1) {
    throw new Error(
      "Expired offer reservation could not be released",
    );
  }

  await client.query(
    `UPDATE dispatch_attempts
     SET status = 'EXPIRED',
         updated_at = NOW()
     WHERE offer_id = $1`,
    [offerId],
  );

  await client.query("COMMIT");
  transactionCommitted = true;

  return sendError(
    reply,
    410,
    "OFFER_EXPIRED",
    "This offer has expired and can no longer be accepted",
  );
}

        if (order.status !== "READY" || order.rider_id !== null) {
          // Release the reservation because this offer cannot
          // result in an assignment anymore.
          await client.query(
            `UPDATE offers
             SET status = 'CANCELLED'
             WHERE id = $1`,
            [offerId],
          );

          await client.query(
            `UPDATE riders
             SET reserved_load = GREATEST(reserved_load - 1, 0),
                 updated_at = NOW()
             WHERE id = $1`,
            [riderId],
          );

          await client.query(
            `UPDATE dispatch_attempts
             SET status = 'CANCELLED',
                 updated_at = NOW()
             WHERE offer_id = $1`,
            [offerId],
          );

          await client.query("COMMIT");
          transactionCommitted = true;
          return sendError(
            reply,
            409,
            "ORDER_UNAVAILABLE",
            "This order is no longer available for assignment",
          );
        }

        // Lock 3: rider. Confirm that this JWT owns the rider profile.
        const riderResult = await client.query<{
          id: string;
          active_load: number;
          reserved_load: number;
          capacity: number;
        }>(
          `SELECT id, active_load, reserved_load, capacity
           FROM riders
           WHERE id = $1
             AND user_id = $2
           FOR UPDATE`,
          [riderId, userId],
        );

        const rider = riderResult.rows[0];

        if (!rider) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            404,
            "RIDER_NOT_FOUND",
            "Rider profile was not found",
          );
        }

        if (rider.reserved_load < 1) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            409,
            "RESERVATION_NOT_FOUND",
            "The rider reservation for this offer is no longer available",
          );
        }

        // Transfer one unit from reserved capacity to active capacity.
        const capacityUpdate = await client.query(
          `UPDATE riders
           SET reserved_load = reserved_load - 1,
               active_load = active_load + 1,
               updated_at = NOW()
           WHERE id = $1
             AND reserved_load >= 1
             AND active_load + reserved_load <= capacity
           RETURNING id`,
          [riderId],
        );

        if (capacityUpdate.rowCount !== 1) {
          throw new Error(
            "Rider capacity reservation could not be converted",
          );
        }

        // Assign the order to the winning rider.
        const orderUpdate = await client.query(
          `UPDATE orders
           SET rider_id = $1,
               updated_at = NOW()
           WHERE id = $2
             AND status = 'READY'
             AND rider_id IS NULL
           RETURNING id`,
          [riderId, orderId],
        );

        if (orderUpdate.rowCount !== 1) {
          throw new Error(
            "Order assignment lost a concurrency race",
          );
        }

        await client.query(
          `UPDATE offers
           SET status = 'ACCEPTED'
           WHERE id = $1
             AND status = 'PENDING'`,
          [offerId],
        );

        await client.query(
          `UPDATE dispatch_attempts
           SET status = 'ACCEPTED',
               updated_at = NOW()
           WHERE offer_id = $1`,
          [offerId],
        );

        await client.query("COMMIT");
        transactionCommitted = true;

        try {
          await refreshOrderDelayReason(orderId);
        } catch (error) {
          request.log.error(
            { err: error, orderId },
            "Failed to refresh order delay reason after rider accepted offer",
          );
        }

        return reply.code(200).send({
          message: "Offer accepted successfully",
          order: {
            id: orderId,
            status: "READY",
            rider_id: riderId,
          },
          offer: {
            id: offerId,
            status: "ACCEPTED",
          },
          rider: {
            id: riderId,
            active_load: rider.active_load + 1,
            reserved_load: rider.reserved_load - 1,
            capacity: rider.capacity,
          },
        });
      } catch (error) {
        if (!transactionCommitted) {
          await client.query("ROLLBACK").catch(() => undefined);
        }

        throw error;
      } finally {
        client.release();
      }
    },
  );
};

export default riderRoutes;