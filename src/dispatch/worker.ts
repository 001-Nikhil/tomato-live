
import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { env } from "../common/env.js";
import { closeDatabaseConnection } from "../common/database.js";
import {
  dispatchOrder,
  expireOffer,
  expireOverdueOffers,
  enqueueUndispatchedReadyOrders,
} from "./engine.js";
import { DISPATCH_QUEUE_NAME } from "./queue.js";

const connection = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: (times: number) => Math.min(times * 200, 2000),
});

connection.on("error", (error: Error) => {
  console.error("Dispatch worker Redis error:", error);
});

const worker = new Worker(
  DISPATCH_QUEUE_NAME,
  async (job) => {
    if (job.name === "dispatch-order") {
      await dispatchOrder(job.data.orderId);
      return;
    }

    if (job.name === "expire-offer") {
      await expireOffer(job.data.offerId);
      return;
    }

    throw new Error(`Unknown dispatch job: ${job.name}`);
  },
  {
    connection,
    concurrency: 10,
  },
);

worker.on("completed", (job) => {
  console.info(`Dispatch job completed: ${job.id}`);
});

worker.on("failed", (job, error) => {
  console.error(`Dispatch job failed: ${job?.id}`, error);
});

let shuttingDown = false;
let expirySweepRunning = false;
let dispatchSweepRunning = false;

const expiryTimer = setInterval(() => {
  if (expirySweepRunning || shuttingDown) return;

  expirySweepRunning = true;

  void expireOverdueOffers()
    .catch((error: unknown) => {
      console.error("Offer expiry sweep failed:", error);
    })
    .finally(() => {
      expirySweepRunning = false;
    });
}, 5_000);

expiryTimer.unref();

const dispatchSweepTimer = setInterval(() => {
  if (dispatchSweepRunning || shuttingDown) return;

  dispatchSweepRunning = true;

  void enqueueUndispatchedReadyOrders()
    .catch((error: unknown) => {
      console.error("Undispatched order sweep failed:", error);
    })
    .finally(() => {
      dispatchSweepRunning = false;
    });
}, 15_000);

dispatchSweepTimer.unref();

let shutdownPromise: Promise<void> | undefined;

const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;

  shuttingDown = true;

  clearInterval(expiryTimer);
  clearInterval(dispatchSweepTimer);

  shutdownPromise = (async () => {
    const failures: unknown[] = [];

    // Wait for sweeps already in progress.
    while (expirySweepRunning || dispatchSweepRunning) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // Stop accepting jobs and wait for active jobs to finish.
    try {
      await worker.close();
    } catch (error) {
      failures.push(error);
    }

    // Close Redis only after the worker has stopped.
    try {
      if (connection.status !== "end") {
        await connection.quit();
      }
    } catch (error) {
      failures.push(error);
      connection.disconnect();
    }

    // Close PostgreSQL after background work has stopped.
    try {
      await closeDatabaseConnection();
    } catch (error) {
      failures.push(error);
    }

    if (failures.length > 0) {
      console.error("Dispatch worker shutdown encountered errors:", failures);
      process.exitCode = 1;
    } else {
      console.info("Tomato Live dispatch worker stopped cleanly");
    }
  })();

  return shutdownPromise;
};

process.once("SIGINT", () => {
  void shutdown();
});

process.once("SIGTERM", () => {
  void shutdown();
});

console.info("Tomato Live dispatch worker started");