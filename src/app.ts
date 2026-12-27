
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import fastifyJwt from "@fastify/jwt";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";

import { env } from "./common/env.js";
import { checkDatabaseConnection } from "./common/database.js";
import { checkRedisConnection } from "./common/redis.js";

import authRoutes from "./auth/routes.js";
import evalRoutes from "./eval/routes.js";
import orderRoutes from "./orders/routes.js";
import riderRoutes from "./riders/routes.js";
import paymentRoutes from "./payments/routes.js";
import trackingRoutes from "./orders/tracking.js";
import supportRoutes from "./support/routes.js";

export interface BuildAppOptions {
  logger?: boolean;
}

export const buildApp = async (
  options: BuildAppOptions = {},
): Promise<FastifyInstance> => {
  const app = Fastify({
    logger: options.logger ?? true,
  });

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: "Tomato Live API",
        description:
          "Real-time food delivery backend with order lifecycle, rider dispatch, live tracking, payments and AI-assisted support.",
        version: "1.0.0",
      },
      tags: [
        { name: "Health", description: "Service health and readiness" },
        { name: "Authentication", description: "User registration and login" },
        { name: "Evaluation", description: "Evaluation actor provisioning" },
        { name: "Orders", description: "Order creation, retrieval and lifecycle" },
        { name: "Riders", description: "Rider presence, offers and assignment" },
        { name: "Payments", description: "Payment webhook integration" },
        { name: "Tracking", description: "Live order tracking" },
        { name: "Support", description: "Grounded order support assistant" },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
        },
      },
    },
  });

  await app.register(fastifySwaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: true,
    },
    staticCSP: true,
  });
  await app.register(fastifyJwt, {
    secret: env.JWT_SECRET,
  });

  await app.register(authRoutes, {
    prefix: "/api/auth",
  });

  await app.register(evalRoutes, {
    prefix: "/api/eval",
  });

  await app.register(orderRoutes, {
    prefix: "/api/orders",
  });

  await app.register(riderRoutes, {
    prefix: "/api/riders",
  });

  await app.register(paymentRoutes, {
    prefix: "/api/payments",
  });

  await app.register(trackingRoutes, {
    prefix: "/api/orders",
  });

  await app.register(supportRoutes, {
    prefix: "/api/support",
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    request.log.error(error);

    const statusCode =
      typeof error.statusCode === "number" &&
      error.statusCode >= 400 &&
      error.statusCode < 500
        ? error.statusCode
        : 500;

    if (statusCode < 500) {
      return reply.code(statusCode).send({
        error: {
          code: error.code ?? "REQUEST_ERROR",
          message: error.message,
          details: null,
        },
      });
    }

    return reply.code(500).send({
      error: {
        code: "INTERNAL_SERVER_ERROR",
        message: "An unexpected error occurred",
        details: null,
      },
    });
  });

  app.get("/health", async () => ({
    status: "ok",
    service: "tomato-live",
    timestamp: new Date().toISOString(),
  }));

  app.get("/ready", async (_request, reply) => {
    const [postgresResult, redisResult] = await Promise.allSettled([
      checkDatabaseConnection(),
      checkRedisConnection(),
    ]);

    const dependencies = {
      postgres:
        postgresResult.status === "fulfilled"
          ? "connected"
          : "unavailable",
      redis:
        redisResult.status === "fulfilled"
          ? "connected"
          : "unavailable",
    };

    const ready =
      postgresResult.status === "fulfilled" &&
      redisResult.status === "fulfilled";

    if (!ready) {
      app.log.error(
        { dependencies },
        "Dependency readiness check failed",
      );
    }

    return reply.code(ready ? 200 : 503).send({
      ready,
      dependencies,
    });
  });

  return app;
};
