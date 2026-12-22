import { Redis } from "ioredis";
import { env } from "./env.js";

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  retryStrategy: (times: number) => Math.min(times * 200, 2000),
});

redis.on("error", (error: Error) => {
  console.error("Redis connection error:", error);
});

export const checkRedisConnection = async (): Promise<void> => {
  if (redis.status === "wait") {
    await redis.connect();
  }

  await redis.ping();
};

export const closeRedisConnection = async (): Promise<void> => {
  if (redis.status !== "end") {
    redis.disconnect();
  }
};
