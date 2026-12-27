
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

import { requireRoles } from "../auth/guards.js";
import { answerSupportQuestion } from "./service.js";

const askSchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().trim().min(3).max(1000),
}).strict();


const supportErrorResponseSchema = {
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

const supportAskBodySchema = {
  type: "object",
  properties: {
    order_id: {
      type: "string",
      format: "uuid",
      description: "Optional order ID. If omitted, the customer's latest order is used.",
    },
    question: {
      type: "string",
      minLength: 3,
      maxLength: 1000,
      description: "Customer support question.",
    },
  },
  required: ["question"],
  additionalProperties: false,
} as const;

const supportAnswerResponseSchema = {
  type: "object",
  properties: {
    order_id: { type: "string", format: "uuid" },
    answer: { type: "string" },
    status: { type: "string" },
    payment_status: {
      type: "string",
      enum: ["PENDING", "PAID", "FAILED"],
    },
    delay_reason: {
      type: "string",
      enum: [
        "rider_far",
        "restaurant_slow",
        "no_rider_available",
        "payment_pending",
        "rider_idle_offline",
        "other",
      ],
    },
    eta: {
      type: "object",
      properties: {
        available: { type: "boolean" },
        distance_km: { type: "number" },
        eta_minutes: { type: "integer" },
        destination: {
          type: "string",
          enum: ["restaurant", "customer"],
        },
        message: { type: "string" },
      },
      required: ["available"],
    },
    source: {
      type: "string",
      enum: ["ai", "fallback"],
    },
  },
  required: [
    "order_id",
    "answer",
    "status",
    "payment_status",
    "delay_reason",
    "eta",
    "source",
  ],
} as const;

const supportRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    "/ask",
    {
    attachValidation: true,
    preHandler: requireRoles("customer"),
    schema: {
      tags: ["Support"],
      summary: "Ask AI customer support",
      description: [
        "Answers questions about the authenticated customer's order.",
        "Only customers may access this endpoint.",
        "If order_id is omitted, the latest order belonging to the authenticated customer is used.",
        "The answer uses AI when configured and available, otherwise a deterministic fallback.",
        "ETA is approximate and may be unavailable when live rider location is missing.",
        "The endpoint never exposes another customer's order.",
      ].join("\n"),
      security: [{ bearerAuth: [] }],
      body: supportAskBodySchema,
      response: {
        200: supportAnswerResponseSchema,
        400: supportErrorResponseSchema,
        404: supportErrorResponseSchema,
      },
    },
  },
    async (request, reply) => {
      const parsed = askSchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.code(400).send({
          error: {
            code: "VALIDATION_ERROR",
            message: "Invalid support question",
            details: z.flattenError(parsed.error),
          },
        });
      }

      const result = await answerSupportQuestion(
        request.user.sub,
        parsed.data.order_id,
        parsed.data.question,
      );

      if (!result) {
        return reply.code(404).send({
          error: {
            code: "ORDER_NOT_FOUND",
            message:
              "No matching order was found for your account.",
            details: null,
          },
        });
      }

      return reply.code(200).send(result);
    },
  );
};

export default supportRoutes;
