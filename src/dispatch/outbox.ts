
import type { FastifyBaseLogger } from "fastify";
import { pool } from "../common/database.js";
import { dispatchQueue } from "./queue.js";

const POLL_INTERVAL_MS = 1_000;
const BATCH_SIZE = 25;
const RECOVERY_INTERVAL_MS = 15_000;
const RECOVERY_BATCH_SIZE = 100;

interface OutboxRow {
  id: string;
  order_id: string;
}

interface ReadyOrderRow {
  id: string;
}

export async function publishPendingDispatches(): Promise<number> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query<OutboxRow>(
      `SELECT id, order_id
       FROM dispatch_outbox
       WHERE status = 'PENDING'
         AND available_at <= NOW()
       ORDER BY available_at, created_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [BATCH_SIZE],
    );

    for (const row of result.rows) {
      await dispatchQueue.add(
        "dispatch-order",
        { orderId: row.order_id },
        { jobId: `outbox-${row.id}` },
      );

      await client.query(
        `UPDATE dispatch_outbox
         SET status = 'ENQUEUED',
             enqueued_at = NOW()
         WHERE id = $1`,
        [row.id],
      );
    }

    await client.query("COMMIT");
    return result.rows.length;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function recoverReadyOrders(): Promise<number> {
  const result = await pool.query<ReadyOrderRow>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM offers off
         WHERE off.order_id = o.id
           AND off.status = 'PENDING'
       )
       AND NOT EXISTS (
         SELECT 1
         FROM dispatch_outbox d
         WHERE d.order_id = o.id
           AND d.status = 'PENDING'
       )
     ORDER BY o.updated_at
     LIMIT $1`,
    [RECOVERY_BATCH_SIZE],
  );

  for (const order of result.rows) {
    await dispatchQueue.add(
      "dispatch-order",
      { orderId: order.id },
      { jobId: `recovery-${order.id}` },
    );
  }

  return result.rows.length;
}

export function startDispatchOutboxPublisher(
  logger: FastifyBaseLogger,
): () => Promise<void> {
  let stopped = false;
  let publishing = false;
  let recovering = false;

  let publishPromise: Promise<void> | undefined;
  let recoveryPromise: Promise<void> | undefined;

  const publish = async (): Promise<void> => {
    if (stopped || publishing) return;

    publishing = true;

    const operation = (async () => {
      try {
        const count = await publishPendingDispatches();

        if (count > 0) {
          logger.info({ count }, "Published dispatch outbox jobs");
        }
      } catch (error) {
        logger.error({ err: error }, "Outbox publishing failed");
      } finally {
        publishing = false;
      }
    })();

    publishPromise = operation;
    await operation;
  };

  const recover = async (): Promise<void> => {
    if (stopped || recovering) return;

    recovering = true;

    const operation = (async () => {
      try {
        const count = await recoverReadyOrders();

        if (count > 0) {
          logger.info({ count }, "Recovered READY orders");
        }
      } catch (error) {
        logger.error({ err: error }, "Dispatch recovery failed");
      } finally {
        recovering = false;
      }
    })();

    recoveryPromise = operation;
    await operation;
  };

  void publish();
  void recover();

  const publishTimer = setInterval(() => {
    void publish();
  }, POLL_INTERVAL_MS);

  const recoveryTimer = setInterval(() => {
    void recover();
  }, RECOVERY_INTERVAL_MS);

  publishTimer.unref();
  recoveryTimer.unref();

  return async (): Promise<void> => {
    if (stopped) {
      await Promise.all([publishPromise, recoveryPromise]);
      return;
    }

    stopped = true;

    clearInterval(publishTimer);
    clearInterval(recoveryTimer);

    await Promise.all([publishPromise, recoveryPromise]);
    logger.info("Dispatch outbox publisher stopped");
  };
}
