import {
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import {
  createRefundRequest,
  processRefund,
} from "./refund-service.js";

import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { env } from "../common/env.js";
import { pool } from "../common/database.js";

const webhookSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.union([
      z.number().finite().nonnegative(),
      z.string().regex(/^\d+(?:\.\d{1,2})?$/),
    ]),
  }),
}).passthrough();

function toCents(value: string): bigint | null {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value)) {
    return null;
  }

  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

const errorResponseSchema = {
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

const paymentRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.removeContentTypeParser("application/json");

  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );

  fastify.post(
    "/webhook",
    {
      attachValidation: true,
      schema: {
        tags: ["Payments"],
        summary: "Process a signed payment webhook",
        description: [
          "Requires X-Signature: t=<unix_seconds>,v1=<hex>.",
          "HMAC-SHA256 is calculated over <t>.<raw request body>.",
          "Timestamps outside a 300-second window are rejected.",
          "The event id is taken from the JSON body.",
          "Duplicate event IDs are acknowledged without reprocessing.",
          "The event amount must match the order total.",
        ].join("\n"),
        headers: {
          type: "object",
          properties: {
            "x-signature": {
              type: "string",
              description: "t=<unix_seconds>,v1=<hex HMAC-SHA256>",
            },
          },
          required: ["x-signature"],
        },
        body: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1, maxLength: 255 },
            type: {
              type: "string",
              enum: ["payment.succeeded", "payment.failed"],
            },
            data: {
              type: "object",
              properties: {
                order_id: { type: "string", format: "uuid" },
                amount: {},
              },
              required: ["order_id", "amount"],
            },
          },
          required: ["id", "type", "data"],
        },
        response: {
          200: {
            type: "object",
            properties: {
              received: { type: "boolean" },
              duplicate: { type: "boolean" },
              order_id: { type: "string" },
              payment_status: { type: "string" },
            },
            required: ["received", "duplicate"],
          },
          400: errorResponseSchema,
          401: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const rawBody = request.body;

      if (!Buffer.isBuffer(rawBody)) {
        return reply.code(400).send({
          error: {
            code: "INVALID_WEBHOOK_BODY",
            message: "Expected a JSON request body",
            details: null,
          },
        });
      }

      const signature = request.headers["x-signature"];

      if (typeof signature !== "string") {
        return reply.code(401).send({
          error: {
            code: "INVALID_WEBHOOK_SIGNATURE",
            message: "Webhook signature is missing",
            details: null,
          },
        });
      }

      const signatureMatch = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(signature);

      if (!signatureMatch) {
        return reply.code(401).send({
          error: {
            code: "INVALID_WEBHOOK_SIGNATURE",
            message: "Webhook signature format is invalid",
            details: null,
          },
        });
      }

      const timestampText = signatureMatch[1];
      const signatureHex = signatureMatch[2];

      if (!timestampText || !signatureHex) {
        return reply.code(401).send({
          error: {
            code: "INVALID_WEBHOOK_SIGNATURE",
            message: "Webhook signature is invalid",
            details: null,
          },
        });
      }

      const timestamp = Number(timestampText);
      const now = Math.floor(Date.now() / 1000);

      if (
        !Number.isSafeInteger(timestamp) ||
        Math.abs(now - timestamp) > 300
      ) {
        return reply.code(401).send({
          error: {
            code: "WEBHOOK_TIMESTAMP_EXPIRED",
            message: "Webhook timestamp is outside the allowed 300-second window",
            details: null,
          },
        });
      }

      const expectedSignature = createHmac("sha256", env.WEBHOOK_SECRET)
        .update(`${timestampText}.`)
        .update(rawBody)
        .digest();

      const receivedSignature = Buffer.from(signatureHex, "hex");

      if (
        receivedSignature.length !== expectedSignature.length ||
        !timingSafeEqual(receivedSignature, expectedSignature)
      ) {
        return reply.code(401).send({
          error: {
            code: "INVALID_WEBHOOK_SIGNATURE",
            message: "Webhook signature verification failed",
            details: null,
          },
        });
      }

      let parsedBody: unknown;

      try {
        parsedBody = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return reply.code(400).send({
          error: {
            code: "INVALID_WEBHOOK_PAYLOAD",
            message: "Webhook body contains invalid JSON",
            details: null,
          },
        });
      }

      const parsedEvent = webhookSchema.safeParse(parsedBody);

      if (!parsedEvent.success) {
        return reply.code(400).send({
          error: {
            code: "INVALID_WEBHOOK_PAYLOAD",
            message: "Webhook event payload is invalid",
            details: null,
          },
        });
      }

      const event = parsedEvent.data;
      const amountCents = toCents(String(event.data.amount));

      if (amountCents === null) {
        return reply.code(400).send({
          error: {
            code: "INVALID_WEBHOOK_AMOUNT",
            message: "Webhook amount must be a valid non-negative amount with at most two decimal places",
            details: null,
          },
        });
      }

      const payloadHash = createHash("sha256")
        .update(rawBody)
        .digest("hex");

      const nextPaymentStatus =
        event.type === "payment.succeeded" ? "PAID" : "FAILED";

      const client = await pool.connect();

      let refundId: string | null = null;
      let transactionCommitted = false;

      try {
        await client.query("BEGIN");

        const orderResult = await client.query<{
          payment_status: string;
          status: string;
          total: string;
        }>(
          `
            SELECT
                  payment_status,
                  status,
                  total::text AS total
                FROM orders
                WHERE id = $1
                FOR UPDATE
          `,
          [event.data.order_id],
        );

        const order = orderResult.rows[0];

        if (!order) {
          await client.query("ROLLBACK");

          return reply.code(404).send({
            error: {
              code: "ORDER_NOT_FOUND",
              message: "Payment order was not found",
              details: null,
            },
          });
        }

        const orderCents = toCents(order.total);

        if (orderCents === null || orderCents !== amountCents) {
          await client.query("ROLLBACK");

          return reply.code(409).send({
            error: {
              code: "PAYMENT_AMOUNT_MISMATCH",
              message: "Webhook amount does not match the order total",
              details: null,
            },
          });
        }

        const insertedEvent = await client.query(
          `
            INSERT INTO payment_webhook_events (
              event_id,
              payload_hash,
              event_type,
              order_id
            )
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (event_id) DO NOTHING
            RETURNING event_id
          `,
          [
            event.id,
            payloadHash,
            event.type,
            event.data.order_id,
          ],
        );

        if (insertedEvent.rowCount === 0) {
          const existingEvent = await client.query<{
            payload_hash: string;
          }>(
            `
              SELECT payload_hash
              FROM payment_webhook_events
              WHERE event_id = $1
            `,
            [event.id],
          );

          await client.query("COMMIT");
          transactionCommitted = true;

          if (existingEvent.rows[0]?.payload_hash !== payloadHash) {
            return reply.code(409).send({
              error: {
                code: "WEBHOOK_ID_REUSED",
                message: "This webhook ID was previously used with a different payload",
                details: null,
              },
            });
          }

          return reply.code(200).send({
            received: true,
            duplicate: true,
          });
        }

        const currentStatus = order.payment_status;

        if (
          currentStatus !== "PENDING" &&
          currentStatus !== nextPaymentStatus
        ) {
          await client.query("ROLLBACK");

          return reply.code(409).send({
            error: {
              code: "PAYMENT_STATE_CONFLICT",
              message: "Payment order already has a conflicting terminal status",
              details: null,
            },
          });
        }

        if (currentStatus === "PENDING") {
          await client.query(
            `
              UPDATE orders
              SET payment_status = $1,
                  updated_at = NOW()
              WHERE id = $2
            `,
            [nextPaymentStatus, event.data.order_id],
          );
        }

        // A payment can succeed after the customer or admin has already
        // cancelled the order. Record the refund in this same transaction.
        if (
          event.type === "payment.succeeded" &&
          order.status === "CANCELLED"
        ) {
          const refund = await createRefundRequest(
            client,
            event.data.order_id,
            order.total,
          );

          refundId = refund.id;
        }

        await client.query("COMMIT");
        transactionCommitted = true;

        // Process only after the payment transaction has committed.
        // Refund-processing errors must not undo or misreport payment success.
        if (refundId) {
          try {
            await processRefund(refundId);
          } catch (error) {
            request.log.error(
              {
                err: error,
                refundId,
                orderId: event.data.order_id,
              },
              "Refund processing failed after payment webhook",
            );
          }
        }

        return reply.code(200).send({
          received: true,
          duplicate: false,
          order_id: event.data.order_id,
          payment_status: nextPaymentStatus,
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

export default paymentRoutes;
