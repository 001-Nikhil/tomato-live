import Fastify from "fastify";
import { env } from "./common/env.js";
import {
  checkDatabaseConnection,
  closeDatabaseConnection,
} from "./common/database.js";
import {
  checkRedisConnection,
  closeRedisConnection,
} from "./common/redis.js";

const app = Fastify({
  logger: true,
});

app.get("/health", async () => {
  return {
    status: "ok",
    service: "tomato-live",
    timestamp: new Date().toISOString(),
  };
});

app.get("/ready", async (_request, reply) => {
  const [postgresResult, redisResult] = await Promise.allSettled([
    checkDatabaseConnection(),
    checkRedisConnection(),
  ]);

  const dependencies = {
    postgres:
      postgresResult.status === "fulfilled" ? "connected" : "unavailable",
    redis:
      redisResult.status === "fulfilled" ? "connected" : "unavailable",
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

app.addHook("onClose", async () => {
  await Promise.all([
    closeDatabaseConnection(),
    closeRedisConnection(),
  ]);
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`Received ${signal}. Shutting down...`);

  try {
    await app.close();
  } catch (error) {
    app.log.error(error, "Graceful shutdown failed");
    process.exitCode = 1;
  }
};

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

const start = async (): Promise<void> => {
  try {
    await app.listen({
      port: env.PORT,
      host: "0.0.0.0",
    });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
    await Promise.all([
      closeDatabaseConnection(),
      closeRedisConnection(),
    ]);
  }
};

void start();
