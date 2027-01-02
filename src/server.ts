
import { buildApp } from "./app.js";
import { env } from "./common/env.js";
import { closeDatabaseConnection } from "./common/database.js";
import { closeRedisConnection } from "./common/redis.js";
import { closeDispatchQueue } from "./dispatch/queue.js";
import { startDispatchOutboxPublisher } from "./dispatch/outbox.js";
import { startRiderPresenceMonitor } from "./riders/presence.js";

const app = await buildApp();

let stopRiderPresenceMonitor: (() => Promise<void>) | undefined;
let stopDispatchOutboxPublisher: (() => Promise<void>) | undefined;
let shuttingDown = false;

app.addHook("onClose", async () => {
  // Stop background publishers and monitors first.
  const stopResults = await Promise.allSettled([
    stopRiderPresenceMonitor?.(),
    stopDispatchOutboxPublisher?.(),
  ]);

  // Attempt every resource cleanup, even if an earlier one failed.
  const resourceResults = await Promise.allSettled([
    closeDispatchQueue(),
    closeDatabaseConnection(),
    closeRedisConnection(),
  ]);

  const failures = [...stopResults, ...resourceResults].filter(
    (result) => result.status === "rejected",
  );

  if (failures.length > 0) {
    app.log.error(
      { failures },
      "One or more application resources failed to close",
    );

    throw new AggregateError(
      failures.map((failure) =>
        failure.status === "rejected" ? failure.reason : failure,
      ),
      "Application resource cleanup failed",
    );
  }

  app.log.info("Application resources closed");
});

const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;

  shuttingDown = true;
  app.log.info(`Received ${signal}. Shutting down...`);

  try {
    await app.close();
  } catch (error) {
    app.log.error(error, "Application shutdown failed");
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

    stopRiderPresenceMonitor =
      startRiderPresenceMonitor(app.log);

    stopDispatchOutboxPublisher =
      startDispatchOutboxPublisher(app.log);

    app.log.info(`Tomato Live API listening on port ${env.PORT}`);
  } catch (error) {
    app.log.error(error, "Server startup failed");
    process.exitCode = 1;
    await shutdown("STARTUP_FAILURE");
  }
};

await start();
