
import type { FastifyBaseLogger } from "fastify";
import { pool } from "../common/database.js";
import { dispatchQueue } from "./queue.js";

const POLL_INTERVAL_MS = 1_000;
const BATCH_SIZE = 10;
const PUBLISH_CONCURRENCY = 5;
const LEASE_DURATION_SECONDS = 60;
const MAX_RETRY_DELAY_SECONDS = 300;

interface OutboxRow {
  id: string;
  order_id: string;
  lease_token: string;
  attempt_count: number;
}

async function claimPendingDispatches(): Promise<OutboxRow[]> {
  const client = await pool.connect();
  let transactionCommitted = false;

  try {
    await client.query("BEGIN");

    const result = await client.query<OutboxRow>(
      `
        WITH candidates AS (
          SELECT id
          FROM dispatch_outbox
          WHERE status = 'PENDING'
            AND available_at <= NOW()
            AND (
              lease_expires_at IS NULL
              OR lease_expires_at <= NOW()
            )
          ORDER BY available_at, created_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        )
        UPDATE dispatch_outbox AS d
        SET lease_token = gen_random_uuid(),
            lease_expires_at =
              NOW() + ($2 * INTERVAL '1 second'),
            attempt_count = d.attempt_count + 1,
            last_error = NULL
        FROM candidates
        WHERE d.id = candidates.id
        RETURNING
          d.id,
          d.order_id,
          d.lease_token,
          d.attempt_count
      `,
      [BATCH_SIZE, LEASE_DURATION_SECONDS],
    );

    await client.query("COMMIT");
    transactionCommitted = true;

    return result.rows;
  } catch (error) {
    if (!transactionCommitted) {
      await client.query("ROLLBACK").catch(() => undefined);
    }

    throw error;
  } finally {
    client.release();
  }
}

async function markDispatchEnqueued(
  row: OutboxRow,
): Promise<boolean> {
  const result = await pool.query(
    `
      UPDATE dispatch_outbox
      SET status = 'ENQUEUED',
          enqueued_at = NOW(),
          lease_token = NULL,
          lease_expires_at = NULL,
          last_error = NULL
      WHERE id = $1
        AND status = 'PENDING'
        AND lease_token = $2
    `,
    [row.id, row.lease_token],
  );

  return result.rowCount === 1;
}

async function scheduleDispatchRetry(
  row: OutboxRow,
  error: unknown,
): Promise<void> {
  const baseDelay = Math.min(
    MAX_RETRY_DELAY_SECONDS,
    2 ** Math.min(row.attempt_count, 8),
  );

  const jitteredDelay = Math.min(
    MAX_RETRY_DELAY_SECONDS,
    Math.ceil(baseDelay * (0.5 + Math.random())),
  );

  const message = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, 2_000);

  await pool.query(
    `
      UPDATE dispatch_outbox
      SET available_at =
            NOW() + ($3 * INTERVAL '1 second'),
          lease_token = NULL,
          lease_expires_at = NULL,
          last_error = $4
      WHERE id = $1
        AND status = 'PENDING'
        AND lease_token = $2
    `,
    [row.id, row.lease_token, jitteredDelay, message],
  );
}

type AddDispatchJob = (
  name: string,
  data: { orderId: string },
  options: { jobId: string },
) => Promise<unknown>;

async function publishOne(
  row: OutboxRow,
  addDispatchJob: AddDispatchJob,
): Promise<boolean> {
  try {
    await addDispatchJob(
      "dispatch-order",
      { orderId: row.order_id },
      {
        jobId: `outbox-${row.id}`,
      },
    );

    return await markDispatchEnqueued(row);
  } catch (error) {
    try {
      await scheduleDispatchRetry(row, error);
    } catch (retryError) {
      throw new AggregateError(
        [error, retryError],
        `Publishing and retry scheduling failed for outbox row ${row.id}`,
      );
    }

    throw new Error(
      `Failed to publish outbox row ${row.id}`,
      { cause: error },
    );
  }
}

export async function publishPendingDispatches(
  addDispatchJob: AddDispatchJob = (name, data, options) =>
    dispatchQueue.add(name, data, options),
): Promise<number> {
  const rows = await claimPendingDispatches();

  if (rows.length === 0) {
    return 0;
  }

  let nextIndex = 0;
  let published = 0;
  const failures: Error[] = [];

  const runPublisher = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;

      if (index >= rows.length) {
        return;
      }

      try {
        const marked = await publishOne(
          rows[index]!,
          addDispatchJob,
        );

        if (marked) {
          published += 1;
        }
      } catch (error) {
        failures.push(
          error instanceof Error
            ? error
            : new Error(String(error)),
        );
      }
    }
  };

  const workerCount = Math.min(
    PUBLISH_CONCURRENCY,
    rows.length,
  );

  await Promise.all(
    Array.from({ length: workerCount }, () => runPublisher()),
  );

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} dispatch outbox operations failed`,
    );
  }

  return published;
}

export function startDispatchOutboxPublisher(
  logger: FastifyBaseLogger,
): () => Promise<void> {
  let stopped = false;
  let publishing = false;
  let publishPromise: Promise<void> | undefined;

  const publish = async (): Promise<void> => {
    if (stopped || publishing) return;

    publishing = true;

    const operation = (async () => {
      try {
        const count = await publishPendingDispatches();

        if (count > 0) {
          logger.info(
            { count },
            "Published dispatch outbox jobs",
          );
        }
      } catch (error) {
        logger.error(
          { err: error },
          "Outbox publishing failed",
        );
      } finally {
        publishing = false;
      }
    })();

    publishPromise = operation;
    await operation;
  };

  void publish();

  const timer = setInterval(() => {
    void publish();
  }, POLL_INTERVAL_MS);

  timer.unref();

  return async (): Promise<void> => {
    if (!stopped) {
      stopped = true;
      clearInterval(timer);
    }

    await publishPromise;

    logger.info("Dispatch outbox publisher stopped");
  };
}
