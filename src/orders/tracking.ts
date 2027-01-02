import type { FastifyPluginAsync } from "fastify";

import { pool } from "../common/database.js";
import { redis } from "../common/redis.js";
import { requireRoles } from "../auth/guards.js";
import { getOrderTrackingData } from "../support/service.js";

const trackingErrorResponseSchema = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: {},
      },
      required: ["code", "message", "details"],
    },
  },
  required: ["error"],
} as const;

const trackingParamsSchema = {
  type: "object",
  properties: {
    id: { type: "string", format: "uuid" },
  },
  required: ["id"],
} as const;

type TrackingOrder = {
  id: string;
  status: string;
  payment_status: string;
  total: string;
  updated_at: Date;
};

type StatusUpdate = {
  type: "status";
  order: {
    id: string;
    status: string;
    total: number;
  };
};

const publishTrackingEvent = async (
  orderId: string,
  event: Record<string, unknown>,
): Promise<void> => {
  try {
    if (redis.status === "wait") {
      await redis.connect();
    }

    await redis.publish(`order:${orderId}`, JSON.stringify(event));
  } catch (error) {
    console.error("Order tracking notification failed:", error);
  }
};

export const publishOrderUpdate = async (
  order: StatusUpdate["order"],
): Promise<void> => {
  await publishTrackingEvent(order.id, {
    type: "status",
    order,
  } satisfies StatusUpdate);
};

export const publishRiderTrackingUpdate = async (
  riderId: string,
  latitude: number,
  longitude: number,
): Promise<void> => {
  try {
    const result = await pool.query<{ id: string }>(
      `
        SELECT id
        FROM orders
        WHERE rider_id = $1
          AND status NOT IN ('DELIVERED', 'CANCELLED')
      `,
      [riderId],
    );

    await Promise.all(
      result.rows.map(async ({ id: orderId }) => {
        const tracking = await getOrderTrackingData(orderId);

        if (!tracking) return;

        await publishTrackingEvent(orderId, {
          type: "rider_location",
          order_id: orderId,
          rider_id: riderId,
          location: {
            lat: latitude,
            lng: longitude,
          },
          updated_at: new Date().toISOString(),
        });

        await publishTrackingEvent(orderId, {
          type: "eta",
          order_id: orderId,
          eta: tracking.eta,
          updated_at: tracking.updated_at,
        });
      }),
    );
  } catch (error) {
    // Tracking is best-effort; a notification failure must not reject
    // a rider location request that has already been persisted.
    console.error("Rider tracking update failed:", error);
  }
};

const trackingRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/:id/track",
        {
      preHandler: requireRoles(
        "customer",
        "restaurant",
        "rider",
        "admin",
      ),
      schema: {
        tags: ["Tracking"],
        summary: "Stream live order tracking updates",
        description: [
          "Opens a Server-Sent Events (SSE) stream for an order.",
          "Requires a Bearer JWT and access to the requested order.",
          "",
          "The initial event is a snapshot containing order status, payment status, total, updated_at and ETA.",
          "Subsequent events are delivered as JSON in SSE data fields:",
          "- status: order status and order summary.",
          "- rider_location: rider ID and latest latitude/longitude.",
          "- eta: latest delivery ETA.",
          "",
          "The server sends a keep-alive comment every 15 seconds.",
          "Content-Type: text/event-stream.",
        ].join("\n"),
        security: [{ bearerAuth: [] }],
        params: trackingParamsSchema,
        response: {
          200: {
            description:
              "SSE stream containing the initial snapshot and subsequent tracking events.",
            content: {
              "text/event-stream": {
                schema: {
                  type: "string",
                  description:
                    "Each event is a JSON object prefixed by data: and terminated by a blank line.",
                },
              },
            },
          },
          401: trackingErrorResponseSchema,
          403: trackingErrorResponseSchema,
          404: trackingErrorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const params = request.params as { id: string };
      const orderId = params.id;
      const subscriber = redis.duplicate();
      const channel = `order:${orderId}`;

      let closed = false;
      let initialized = false;
      const pendingMessages: string[] = [];

      const cleanup = (): void => {
        if (closed) return;

        closed = true;
        clearInterval(heartbeat);
        subscriber.disconnect();
      };

      const heartbeat = setInterval(() => {
        if (!reply.raw.destroyed) {
          reply.raw.write(": keep-alive\n\n");
        } else {
          cleanup();
        }
      }, 15000);
      reply.raw.on("close", cleanup);

      try {
        const accessResult = await pool.query<TrackingOrder>(
          `
            SELECT
              o.id,
              o.status,
              o.payment_status,
              o.total::text AS total,
              o.updated_at
            FROM orders o
            WHERE o.id = $1
              AND (
                $2 = 'admin'
                OR (
                  $2 = 'customer'
                  AND o.customer_id = $3
                )
                OR (
                  $2 = 'restaurant'
                  AND EXISTS (
                    SELECT 1
                    FROM restaurants r
                    WHERE r.id = o.restaurant_id
                      AND r.user_id = $3
                  )
                )
                OR (
                  $2 = 'rider'
                  AND EXISTS (
                    SELECT 1
                    FROM riders r
                    WHERE r.id = o.rider_id
                      AND r.user_id = $3
                  )
                )
              )
          `,
          [
            orderId,
            request.user.role,
            request.user.sub,
          ],
        );

        const order = accessResult.rows[0];

        if (!order) {
          cleanup();

          return reply.code(404).send({
            error: {
              code: "ORDER_NOT_FOUND",
              message: "Order does not exist or you cannot access it",
              details: null,
            },
          });
        }

        subscriber.on("message", (receivedChannel, message) => {
          if (receivedChannel !== channel || closed) return;

          if (!initialized) {
            pendingMessages.push(message);
            return;
          }

          if (!reply.raw.destroyed) {
            reply.raw.write(`data: ${message}\n\n`);
          }
        });
        if (closed) return;

        if (subscriber.status === "wait") {
          await subscriber.connect();
        }

        if (closed) return;

        await subscriber.subscribe(channel);

        if (closed) return;

        const tracking = await getOrderTrackingData(orderId);

        if (!tracking) {
          cleanup();
          return reply.code(404).send({
            error: {
              code: "ORDER_NOT_FOUND",
              message: "Order does not exist or you cannot access it",
              details: null,
            },
          });
        }

        reply.hijack();

        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        reply.raw.write(
          `data: ${JSON.stringify({
            type: "snapshot",
            order: {
              id: tracking.id,
              status: tracking.status,
              payment_status: tracking.payment_status,
              total: tracking.total,
              updated_at: tracking.updated_at,
            },
            eta: tracking.eta,
          })}\n\n`,
        );

        initialized = true;

        for (const message of pendingMessages) {
          if (reply.raw.destroyed) break;
          reply.raw.write(`data: ${message}\n\n`);
        }

        pendingMessages.length = 0;

      } catch (error) {
        cleanup();

        if (!reply.sent) {
          throw error;
        }

        request.log.error(error, "Order tracking stream failed");
        reply.raw.end();
      }
    },
  );
};

export default trackingRoutes;
