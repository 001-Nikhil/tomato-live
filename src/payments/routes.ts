
import {
  createHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";

import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { env } from "../common/env.js";
import { pool } from "../common/database.js";

const webhookSchema = z
  .object({
    type: z.enum([
      "payment.succeeded",
      "payment.failed",
    ]),
    data: z.object({
      order_id: z.string().uuid(),
    }),
  })
  .passthrough();


const paymentErrorResponseSchema = {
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

const paymentWebhookBodySchema = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: ["payment.succeeded", "payment.failed"],
    },
    data: {
      type: "object",
      properties: {
        order_id: { type: "string", format: "uuid" },
      },
      required: ["order_id"],
      additionalProperties: true,
    },
  },
  required: ["type", "data"],
  additionalProperties: true,
} as const;

const paymentWebhookHeadersSchema = {
  type: "object",
  properties: {
    "x-webhook-id": {
      type: "string",
      minLength: 1,
      maxLength: 255,
      description: "Unique identifier for replay protection.",
    },
    "x-webhook-signature": {
      type: "string",
      pattern: "^sha256=[a-fA-F0-9]{64}$",
      description: "HMAC-SHA256 signature of the exact raw request body.",
    },
  },
  required: ["x-webhook-id", "x-webhook-signature"],
} as const;

const paymentWebhookSuccessSchema = {
  oneOf: [
    {
      type: "object",
      properties: {
        received: { type: "boolean", const: true },
        duplicate: { type: "boolean", const: true },
      },
      required: ["received", "duplicate"],
    },
    {
      type: "object",
      properties: {
        received: { type: "boolean", const: true },
        duplicate: { type: "boolean", const: false },
        order_id: { type: "string", format: "uuid" },
        payment_status: {
          type: "string",
          enum: ["PAID", "FAILED"],
        },
      },
      required: [
        "received",
        "duplicate",
        "order_id",
        "payment_status",
      ],
    },
  ],
} as const;


const paymentRoutes: FastifyPluginAsync = async (fastify) => {
  // Preserve the exact request bytes for HMAC verification.
  // This parser is scoped to the payment routes plugin.
  fastify.removeContentTypeParser("application/json");

  fastify.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_request, body, done) => {
      done(null, body);
    },
  );

  fastify.post("/webhook",
    {
    attachValidation: true,
    schema: {
      tags: ["Payments"],
      summary: "Process a payment webhook",
      description: [
        "Processes payment.succeeded and payment.failed events.",
        "Requires x-webhook-id and x-webhook-signature headers.",
        "The signature must be HMAC-SHA256 of the exact raw JSON request body using WEBHOOK_SECRET, formatted as sha256=<hex>.",
        "Repeated event IDs with identical payloads are acknowledged as duplicates.",
        "Reusing an event ID with a different payload returns 409.",
        "Payment state changes are performed transactionally.",
        "The raw-body parser is retained for signature verification; request validation is performed by the webhook handler.",
      ].join("\n"),
      headers: paymentWebhookHeadersSchema,
      body: paymentWebhookBodySchema,
      response: {
        200: paymentWebhookSuccessSchema,
        400: paymentErrorResponseSchema,
        401: paymentErrorResponseSchema,
        404: paymentErrorResponseSchema,
        409: paymentErrorResponseSchema,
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

    const eventId = request.headers["x-webhook-id"];
    const signature = request.headers["x-webhook-signature"];

    if (
      typeof eventId !== "string" ||
      eventId.length === 0 ||
      eventId.length > 255
    ) {
      return reply.code(400).send({
        error: {
          code: "INVALID_WEBHOOK_ID",
          message: "A valid x-webhook-id header is required",
          details: null,
        },
      });
    }

    if (typeof signature !== "string") {
      return reply.code(401).send({
        error: {
          code: "INVALID_WEBHOOK_SIGNATURE",
          message: "Webhook signature is missing",
          details: null,
        },
      });
    }

    const signatureMatch =
      /^sha256=([a-f0-9]{64})$/i.exec(signature);

    if (!signatureMatch) {
      return reply.code(401).send({
        error: {
          code: "INVALID_WEBHOOK_SIGNATURE",
          message: "Webhook signature is invalid",
          details: null,
        },
      });
    }

    const expectedSignature = createHmac(
      "sha256",
      env.WEBHOOK_SECRET,
    )
      .update(rawBody)
      .digest();

    const signatureHex = signatureMatch[1];

    if (!signatureHex) {
    return reply.code(401).send({
        error: {
        code: "INVALID_WEBHOOK_SIGNATURE",
        message: "Webhook signature is invalid",
        details: null,
        },
    });
    }

    const receivedSignature = Buffer.from(signatureHex, "hex");

    if (
      receivedSignature.length !== expectedSignature.length ||
      !timingSafeEqual(
        receivedSignature,
        expectedSignature,
      )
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

    const payloadHash = createHash("sha256")
      .update(rawBody)
      .digest("hex");

    const nextPaymentStatus =
      event.type === "payment.succeeded"
        ? "PAID"
        : "FAILED";

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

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
          eventId,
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
          [eventId],
        );

        await client.query("COMMIT");

        if (
          existingEvent.rows[0]?.payload_hash !== payloadHash
        ) {
          return reply.code(409).send({
            error: {
              code: "WEBHOOK_ID_REUSED",
              message:
                "This webhook ID was previously used with a different payload",
              details: null,
            },
          });
        }

        return reply.code(200).send({
          received: true,
          duplicate: true,
        });
      }

      const orderResult = await client.query<{
        payment_status: string;
      }>(
        `
          SELECT payment_status
          FROM orders
          WHERE id = $1
          FOR UPDATE
        `,
        [event.data.order_id],
      );

      if (orderResult.rowCount === 0) {
        await client.query("ROLLBACK");

        return reply.code(404).send({
          error: {
            code: "ORDER_NOT_FOUND",
            message: "Payment order was not found",
            details: null,
          },
        });
      }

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

    const currentStatus = order.payment_status;

      if (
        currentStatus !== "PENDING" &&
        currentStatus !== nextPaymentStatus
      ) {
        await client.query("ROLLBACK");

        return reply.code(409).send({
          error: {
            code: "PAYMENT_STATE_CONFLICT",
            message:
              "Payment order already has a conflicting terminal status",
            details: null,
          },
        });
      }

      if (currentStatus === "PENDING") {
        await client.query(
          `
            UPDATE orders
            SET
              payment_status = $1,
              updated_at = NOW()
            WHERE id = $2
          `,
          [
            nextPaymentStatus,
            event.data.order_id,
          ],
        );
      }

      await client.query("COMMIT");

      return reply.code(200).send({
        received: true,
        duplicate: false,
        order_id: event.data.order_id,
        payment_status: nextPaymentStatus,
      });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  });
};

export default paymentRoutes;
