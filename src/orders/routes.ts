import { createHash } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";

import { pool } from "../common/database.js";
import { requireRoles } from "../auth/guards.js";
import { publishOrderUpdate } from "./tracking.js";
import { refreshOrderDelayReason } from "../support/service.js";
import {
  createRefundRequest,
  processRefund,
} from "../payments/refund-service.js";

const orderSchema = z
  .object({
    restaurant_id: z.string().uuid(),
    items: z
      .array(
        z
          .object({
            name: z.string().trim().min(1).max(120),
            price: z
              .number()
              .finite()
              .positive()
              .max(1_000_000)
              .refine(
                (value) =>
                  Math.abs(value * 100 - Math.round(value * 100)) < 1e-7,
                "Price must have at most 2 decimal places",
              ),
            qty: z.number().int().min(1).max(99),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    delivery: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .strict(),
  })
  .strict();

const statusUpdateSchema = z
  .object({
    status: z.enum([
      "ACCEPTED",
      "READY",
      "PICKED_UP",
      "DELIVERED",
      "CANCELLED",
    ]),
  })
  .strict();

type OrderRow = {
  id: string;
  status: string;
  total: string;
  request_hash?: string;
};

type OrderResponse = {
  id: string;
  status: string;
  total: number;
};

type LockedOrder = {
  id: string;
  status: string;
  payment_status: string;
  total: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
};

const toOrderResponse = (row: OrderRow): OrderResponse => ({
  id: row.id,
  status: row.status,
  total: Number(row.total),
});

const isIdempotencyConflict = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;

  const databaseError = error as {
    code?: string;
    constraint?: string;
  };

  return (
    databaseError.code === "23505" &&
    databaseError.constraint === "idempotency_user_key_unique"
  );
};

const sendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details: unknown = null,
) => {
  return reply.code(statusCode).send({
    error: {
      code,
      message,
      details,
    },
  });
};

const allowedTransitions: Record<string, string[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

const errorResponseSchema = {
  type: "object",
  additionalProperties: false,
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

const orderSummarySchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "status", "total"],
  properties: {
    id: { type: "string", format: "uuid" },
    status: {
      type: "string",
      enum: [
        "PLACED",
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ],
    },
    total: { type: "number" },
  },
};

const orderDetailSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "status",
    "payment_status",
    "total",
    "items",
    "restaurant",
    "rider_id",
    "delivery",
    "delay_reason",
    "created_at",
    "updated_at",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    status: {
      type: "string",
      enum: [
        "PLACED",
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ],
    },
    payment_status: { type: "string" },
    total: { type: "number" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "price", "qty"],
        properties: {
          name: { type: "string" },
          price: { type: "number" },
          qty: { type: "integer" },
        },
      },
    },
    restaurant: {
      type: "object",
      additionalProperties: false,
      required: ["id", "name"],
      properties: {
        id: { type: "string", format: "uuid" },
        name: { type: "string" },
      },
    },
    rider_id: {
      type: ["string", "null"],
      format: "uuid",
    },
    delivery: {
      type: "object",
      additionalProperties: false,
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number" },
        lng: { type: "number" },
      },
    },
    delay_reason: {
      type: ["string", "null"],
      enum: [
        "rider_far",
        "restaurant_slow",
        "no_rider_available",
        "other",
        "payment_pending",
        "rider_idle_offline",
        null,
      ],
    },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
};

const createOrderBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["restaurant_id", "items", "delivery"],
  properties: {
    restaurant_id: {
      type: "string",
      format: "uuid",
    },
    items: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "price", "qty"],
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 120,
          },
          price: {
            type: "number",
            exclusiveMinimum: 0,
            maximum: 1000000,
            multipleOf: 0.01,
          },
          qty: {
            type: "integer",
            minimum: 1,
            maximum: 99,
          },
        },
      },
    },
    delivery: {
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
    },
  },
};

const updateOrderStatusBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["status"],
  properties: {
    status: {
      type: "string",
      enum: [
        "ACCEPTED",
        "READY",
        "PICKED_UP",
        "DELIVERED",
        "CANCELLED",
      ],
    },
  },
};

const orderRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/:id",
    {
      attachValidation: true,
      schema: {
        tags: ["Orders"],
        summary: "Get order details",
        description:
          "Retrieve an order by ID. Access is restricted to its customer, owning restaurant, assigned rider, or an admin.",
        security: [{ bearerAuth: [] }],
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", format: "uuid" },
          },
        },
        response: {
          200: {
            type: "object",
            required: ["order"],
            properties: {
              order: orderDetailSchema,
            },
          },
          400: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
      preHandler: requireRoles("customer", "restaurant", "rider", "admin"),
    },
    async (request, reply) => {
      const params = request.params as { id: string };
      const parsedId = z.string().uuid().safeParse(params.id);

      if (!parsedId.success) {
        return sendError(
          reply,
          400,
          "VALIDATION_ERROR",
          "A valid order ID is required",
        );
      }

      const result = await pool.query<{
        id: string;
        status: string;
        payment_status: string;
        total: string;
        items: unknown;
        dest_lat: number | string;
        dest_lng: number | string;
        delay_reason: string | null;
        created_at: Date;
        updated_at: Date;
        restaurant_id: string;
        restaurant_name: string;
        rider_id: string | null;
      }>(
        `SELECT
           o.id,
           o.status,
           o.payment_status,
           o.total::text AS total,
           o.items,
           o.dest_lat,
           o.dest_lng,
           o.delay_reason,
           o.created_at,
           o.updated_at,
           r.id AS restaurant_id,
           r.name AS restaurant_name,
           o.rider_id
         FROM orders o
         JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.id = $1
           AND (
             $3 = 'admin'
             OR ($3 = 'customer' AND o.customer_id = $2)
             OR (
               $3 = 'restaurant'
               AND EXISTS (
                 SELECT 1 FROM restaurants owned
                 WHERE owned.id = o.restaurant_id
                   AND owned.user_id = $2
               )
             )
             OR (
               $3 = 'rider'
               AND EXISTS (
                 SELECT 1 FROM riders assigned
                 WHERE assigned.id = o.rider_id
                   AND assigned.user_id = $2
               )
             )
           )
         LIMIT 1`,
        [parsedId.data, request.user.sub, request.user.role],
      );

      const order = result.rows[0];

      if (!order) {
        return sendError(
          reply,
          404,
          "ORDER_ACCESS_NOT_FOUND",
          "No matching order was found for your account",
        );
      }

      return reply.code(200).send({
        order: {
          id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          total: Number(order.total),
          items: order.items,
          restaurant: {
            id: order.restaurant_id,
            name: order.restaurant_name,
          },
          rider_id: order.rider_id,
          delivery: {
            lat: Number(order.dest_lat),
            lng: Number(order.dest_lng),
          },
          delay_reason: order.delay_reason,
          created_at: order.created_at,
          updated_at: order.updated_at,
        },
      });
    },
  );

  app.post(
    "/",
    {
      schema: {
        tags: ["Orders"],
        summary: "Create an order",
        description:
          "Create a food delivery order. Requires a customer account and an Idempotency-Key header to prevent duplicate orders.",
        security: [{ bearerAuth: [] }],
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: {
            "idempotency-key": {
              type: "string",
              minLength: 1,
              maxLength: 255,
              description:
                "Unique key for this order creation request. Reusing the same key with the same payload returns the existing order.",
            },
          },
        },
        body: createOrderBodySchema,
        response: {
          200: {
            type: "object",
            required: ["order"],
            properties: {
              order: orderSummarySchema,
            },
          },
          201: {
            type: "object",
            required: ["order"],
            properties: {
              order: orderSummarySchema,
            },
          },
          400: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
        },
      },
      preHandler: requireRoles("customer"),
    },
    async (request, reply) => {
      const idempotencyHeader = request.headers["idempotency-key"];

      if (
        typeof idempotencyHeader !== "string" ||
        idempotencyHeader.trim().length === 0 ||
        idempotencyHeader.trim().length > 255
      ) {
        return sendError(
          reply,
          400,
          "INVALID_IDEMPOTENCY_KEY",
          "A valid Idempotency-Key header is required",
        );
      }

      const idempotencyKey = idempotencyHeader.trim();
      const parsed = orderSchema.safeParse(request.body);

      if (!parsed.success) {
        return sendError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid order request",
          parsed.error.issues,
        );
      }

      const body = parsed.data;

      const normalizedItems = body.items.map((item) => {
        const priceCents = Math.round(item.price * 100);

        return {
          name: item.name,
          priceCents,
          qty: item.qty,
        };
      });

      const totalCents = normalizedItems.reduce(
        (total, item) => total + item.priceCents * item.qty,
        0,
      );

      if (
        !Number.isSafeInteger(totalCents) ||
        totalCents <= 0 ||
        totalCents > 999_999_999_999
      ) {
        return sendError(
          reply,
          400,
          "INVALID_ORDER_TOTAL",
          "The calculated order total is outside the supported range",
        );
      }

      const total =
        `${Math.floor(totalCents / 100)}.` +
        String(totalCents % 100).padStart(2, "0");

      const requestHash = createHash("sha256")
        .update(
          JSON.stringify({
            restaurant_id: body.restaurant_id,
            items: normalizedItems,
            delivery: body.delivery,
          }),
        )
        .digest("hex");

      const restaurantResult = await pool.query(
        "SELECT id FROM restaurants WHERE id = $1",
        [body.restaurant_id],
      );

      if (restaurantResult.rowCount === 0) {
        return sendError(
          reply,
          404,
          "RESTAURANT_NOT_FOUND",
          "The requested restaurant does not exist",
        );
      }

      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        const orderResult = await client.query<OrderRow>(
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
           VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6)
           RETURNING id, status, total::text AS total`,
          [
            request.user.sub,
            body.restaurant_id,
            total,
            JSON.stringify(
              body.items.map((item, index) => ({
                name: item.name,
                price: normalizedItems[index]!.priceCents / 100,
                qty: item.qty,
              })),
            ),
            body.delivery.lat,
            body.delivery.lng,
          ],
        );

        const order = orderResult.rows[0];

        if (!order) {
          throw new Error("Order creation returned no row");
        }

        await client.query(
          `INSERT INTO order_events (
             order_id,
             type,
             from_status,
             to_status,
             meta
           )
           VALUES ($1, 'ORDER_CREATED', NULL, 'PLACED', '{}'::jsonb)`,
          [order.id],
        );

        await client.query(
          `INSERT INTO idempotency_keys (
             user_id,
             key,
             request_hash,
             order_id
           )
           VALUES ($1, $2, $3, $4)`,
          [
            request.user.sub,
            idempotencyKey,
            requestHash,
            order.id,
          ],
        );

        await client.query("COMMIT");


        return reply.code(201).send({
          order: toOrderResponse(order),
        });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);

        if (!isIdempotencyConflict(error)) {
          throw error;
        }

        const existingResult = await pool.query<OrderRow>(
          `SELECT o.id, o.status, o.total::text AS total,
                  k.request_hash
           FROM idempotency_keys k
           JOIN orders o ON o.id = k.order_id
           WHERE k.user_id = $1 AND k.key = $2`,
          [request.user.sub, idempotencyKey],
        );

        const existing = existingResult.rows[0];

        if (!existing) {
          throw error;
        }

        if (existing.request_hash !== requestHash) {
          return sendError(
            reply,
            422,
            "IDEMPOTENCY_KEY_REUSED",
            "This Idempotency-Key was already used with a different request",
          );
        }

        return reply.code(200).send({
          order: toOrderResponse(existing),
        });
      } finally {
        client.release();
      }
    },
  );


  app.post(
    "/:id/status",
    {
      schema: {
        tags: ["Orders"],
        summary: "Update an order's status",
        description:
          "Transition an order to its next state. Restaurants can accept or mark orders ready, assigned riders can pick up or deliver orders, and customers or admins can cancel orders. Acceptance requires confirmed payment. Invalid transitions return 409.",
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
        body: updateOrderStatusBodySchema,
        response: {
          200: {
            type: "object",
            required: ["order"],
            properties: {
              order: orderSummarySchema,
            },
          },
          400: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
      preHandler: requireRoles(
        "restaurant",
        "rider",
        "customer",
        "admin",
      ),
    },
    async (request, reply) => {
      const params = z
        .object({ id: z.string().uuid() })
        .safeParse(request.params);

      if (!params.success) {
        return sendError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid order ID",
          params.error.issues,
        );
      }

      const parsed = statusUpdateSchema.safeParse(request.body);

      if (!parsed.success) {
        return sendError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid order status update",
          parsed.error.issues,
        );
      }

      const orderId = params.data.id;
      const nextStatus = parsed.data.status;
      const actorId = request.user.sub;
      const actorRole = request.user.role;

      const client = await pool.connect();
      let refundId: string | null = null;
      let transactionCommitted = false;

      try {
        await client.query("BEGIN");

        const currentResult = await client.query<LockedOrder>(
          `SELECT
            id,
            status,
            payment_status,
            total::text AS total,
            customer_id,
            restaurant_id,
            rider_id
          FROM orders
          WHERE id = $1
          FOR UPDATE`,
          [orderId],
        );

        const current = currentResult.rows[0];

        if (!current) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            404,
            "ORDER_NOT_FOUND",
            "The requested order does not exist",
          );
        }

        let authorized = false;

        if (
          actorRole === "restaurant" &&
          ["ACCEPTED", "READY"].includes(nextStatus)
        ) {
          const result = await client.query(
            `SELECT id FROM restaurants
             WHERE id = $1 AND user_id = $2`,
            [current.restaurant_id, actorId],
          );

          authorized = result.rowCount === 1;
        }

        if (
          actorRole === "rider" &&
          ["PICKED_UP", "DELIVERED"].includes(nextStatus) &&
          current.rider_id
        ) {
          const result = await client.query(
            `SELECT id FROM riders
             WHERE id = $1 AND user_id = $2`,
            [current.rider_id, actorId],
          );

          authorized = result.rowCount === 1;
        }

        if (
          actorRole === "customer" &&
          nextStatus === "CANCELLED"
        ) {
          authorized = current.customer_id === actorId;
        }

        if (actorRole === "admin" && nextStatus === "CANCELLED") {
          authorized = true;
        }

        if (!authorized) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            403,
            "FORBIDDEN",
            "You are not authorized to perform this order status transition",
          );
        }

        const allowed = allowedTransitions[current.status] ?? [];

        if (!allowed.includes(nextStatus)) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            409,
            "ILLEGAL_TRANSITION",
            `Cannot move an order from ${current.status} to ${nextStatus}`,
          );
        }

        if (
          nextStatus === "ACCEPTED" &&
          current.payment_status !== "PAID"
        ) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            409,
            "PAYMENT_PENDING",
            "The order cannot be accepted until payment is confirmed",
          );
        }

        const updateResult = await client.query<OrderRow>(
          `UPDATE orders
           SET status = $1,
               updated_at = NOW()
           WHERE id = $2
             AND status = $3
           RETURNING id, status, total::text AS total`,
          [nextStatus, orderId, current.status],
        );

        const updatedOrder = updateResult.rows[0];

        if (!updatedOrder) {
          await client.query("ROLLBACK");

          return sendError(
            reply,
            409,
            "ILLEGAL_TRANSITION",
            "The order status changed concurrently; retry using its latest status",
          );
        }

        await client.query(
          `INSERT INTO order_events (
             order_id,
             type,
             from_status,
             to_status,
             meta
           )
           VALUES (
             $1,
             'STATUS_CHANGED',
             $2,
             $3,
             $4::jsonb
           )`,
          [
            orderId,
            current.status,
            nextStatus,
            JSON.stringify({
              actor_id: actorId,
              actor_role: actorRole,
            }),
          ],
        );

        // A READY order must be queued for asynchronous rider dispatch.
        // The outbox record is committed atomically with the status change.
        if (nextStatus === "READY") {
          await client.query(
            `INSERT INTO dispatch_outbox (order_id)
             VALUES ($1)
             ON CONFLICT (order_id) DO NOTHING`,
            [orderId],
          );
        }

        // If an order is cancelled before rider assignment, release
        // every pending offer reservation.
        if (nextStatus === "CANCELLED" && !current.rider_id) {
          await client.query(
            `WITH cancelled_offers AS (
               UPDATE offers
               SET status = 'CANCELLED'
               WHERE order_id = $1
                 AND status = 'PENDING'
               RETURNING id, rider_id
             ),
             released_reservations AS (
               UPDATE riders r
               SET reserved_load = GREATEST(
                 r.reserved_load - reservations.offer_count,
                 0
               )
               FROM (
                 SELECT rider_id, COUNT(*)::INTEGER AS offer_count
                 FROM cancelled_offers
                 GROUP BY rider_id
               ) reservations
               WHERE r.id = reservations.rider_id
               RETURNING r.id
             )
             UPDATE dispatch_attempts
             SET status = 'CANCELLED',
                 updated_at = NOW()
             WHERE offer_id IN (
               SELECT id FROM cancelled_offers
             )`,
            [orderId],
          );
        }

        if (
          ["DELIVERED", "CANCELLED"].includes(nextStatus) &&
          current.rider_id
        ) {
          await client.query(
            `UPDATE riders
             SET active_load = GREATEST(active_load - 1, 0)
             WHERE id = $1`,
            [current.rider_id],
          );
        }

        // Create a durable refund request atomically with cancellation.
        // The unique order_id constraint prevents duplicate refund records.
        if (
          nextStatus === "CANCELLED" &&
          current.payment_status === "PAID"
        ) {
          const refund = await createRefundRequest(
            client,
            orderId,
            current.total,
          );

          refundId = refund.id;
        }

        await client.query("COMMIT");
        transactionCommitted = true;

        // Refund processing is post-commit work.
        // The durable refund record allows recovery if processing fails.
        if (refundId) {
          try {
            await processRefund(refundId);
          } catch (error) {
            request.log.error(
              { err: error, refundId, orderId },
              "Refund processing failed after order cancellation",
            );
          }
        }

        // Post-commit support refresh must not invalidate the status change.
        try {
          await refreshOrderDelayReason(orderId);
        } catch (error) {
          request.log.error(
            { err: error, orderId },
            "Failed to refresh order delay reason after status change",
          );
        }

        // SSE publication is also post-commit work.
        try {
          await publishOrderUpdate(toOrderResponse(updatedOrder));
        } catch (error) {
          request.log.error(
            { err: error, orderId },
            "Failed to publish order update after status change",
          );
        }

        return reply.code(200).send({
          order: toOrderResponse(updatedOrder),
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
export default orderRoutes;
