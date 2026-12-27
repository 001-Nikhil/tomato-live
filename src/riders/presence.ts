
import type { FastifyBaseLogger } from "fastify";
import { pool } from "../common/database.js";

const OFFLINE_AFTER_SECONDS = 60;
const SWEEP_INTERVAL_MS = 10_000;

export const markStaleRidersOffline = async (): Promise<number> => {
  const result = await pool.query<{ id: string }>(
    `UPDATE riders
     SET online = FALSE,
         updated_at = NOW()
     WHERE online = TRUE
       AND (
         last_seen_at IS NULL
         OR last_seen_at < NOW() - ($1 * INTERVAL '1 second')
       )
     RETURNING id`,
    [OFFLINE_AFTER_SECONDS],
  );

  return result.rowCount ?? 0;
};

export const startRiderPresenceMonitor = (
  logger: FastifyBaseLogger,
): (() => Promise<void>) => {
  let running = false;
  let stopped = false;
  let sweepPromise: Promise<void> | undefined;

  const sweep = async (): Promise<void> => {
    if (running || stopped) return;

    running = true;

    sweepPromise = (async () => {
      try {
        const count = await markStaleRidersOffline();

        if (count > 0) {
          logger.info(
            { count },
            "Marked stale riders offline",
          );
        }
      } catch (error) {
        logger.error(error, "Rider presence sweep failed");
      } finally {
        running = false;
      }
    })();

    await sweepPromise;
  };

  void sweep();

  const timer = setInterval(() => {
    void sweep();
  }, SWEEP_INTERVAL_MS);

  timer.unref();

  return async () => {
    stopped = true;
    clearInterval(timer);

    await sweepPromise;
    logger.info("Rider presence monitor stopped");
  };
};