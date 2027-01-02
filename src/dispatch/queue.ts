
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { env } from "../common/env.js";

export const DISPATCH_QUEUE_NAME = "tomato-dispatch";

export const dispatchConnection = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  retryStrategy: (times: number) => Math.min(times * 200, 2000),
});

dispatchConnection.on("error", (error: Error) => {
  console.error("Dispatch Redis connection error:", error);
});

export type DispatchJob =
  | {
      orderId: string;
    }
  | {
      offerId: string;
    };

export const dispatchQueue = new Queue<DispatchJob>(
  DISPATCH_QUEUE_NAME,
  {
    connection: dispatchConnection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: 1000,
      removeOnFail: 5000,
    },
  },
);

export const closeDispatchQueue = async (): Promise<void> => {
  const failures: unknown[] = [];

  try {
    await dispatchQueue.close();
  } catch (error) {
    failures.push(error);
  }

  try {
    if (dispatchConnection.status !== "end") {
      await dispatchConnection.quit();
    }
  } catch (error) {
    failures.push(error);
    dispatchConnection.disconnect();
  }

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "Failed to close dispatch queue resources",
    );
  }
};
