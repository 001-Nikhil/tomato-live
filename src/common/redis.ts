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


const UPDATE_RIDER_LOCATION_SCRIPT = `
  local current = redis.call("HGET", KEYS[2], ARGV[1])

  if current then
    local incoming = ARGV[4]

    if #incoming < #current then
      return 0
    end

    if #incoming == #current and incoming <= current then
      return 0
    end
  end

  redis.call(
    "GEOADD",
    KEYS[1],
    ARGV[2],
    ARGV[3],
    ARGV[1]
  )

  redis.call("HSET", KEYS[2], ARGV[1], ARGV[4])

  return 1
`;

export const updateRiderLocationIfNewer = async (
  riderId: string,
  longitude: number,
  latitude: number,
  version: string,
): Promise<boolean> => {
  const result = await redis.eval(
    UPDATE_RIDER_LOCATION_SCRIPT,
    2,
    "riders:locations",
    "riders:location_versions",
    riderId,
    String(longitude),
    String(latitude),
    version,
  );

  return Number(result) === 1;
};