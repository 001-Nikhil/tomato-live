
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";

import { pool } from "../common/database.js";
import { env } from "../common/env.js";

export type RefundStatus =
  | "PENDING"
  | "PROCESSING"
  | "SUCCEEDED"
  | "FAILED"
  | "REQUIRES_MANUAL_REVIEW";

type RefundRow = {
  id: string;
  order_id: string;
  amount: string;
  status: RefundStatus;
  attempt_count: number;
  lease_expires_at: Date | null;
  lease_token: string | null;
};

export type RefundProviderResult = {
  success: boolean;
  providerRef: string | null;
  failureReason: string | null;
};

export interface RefundProvider {
  readonly name: string;
  readonly supportsIdempotency: boolean;

  refund(input: {
    refundId: string;
    orderId: string;
    amount: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<RefundProviderResult>;
}

const REFUND_LEASE_MS = 60_000;
const PROVIDER_TIMEOUT_MS = 45_000;
const MAX_ATTEMPTS = 5;

class SimulatedRefundProvider implements RefundProvider {
  readonly name = "simulated-test";
  readonly supportsIdempotency = true;

  async refund(input: {
    refundId: string;
    orderId: string;
    amount: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<RefundProviderResult> {
    if (input.signal.aborted) {
      throw new Error("Simulated refund request aborted");
    }

    return {
      success: true,
      providerRef: `test-refund-${input.idempotencyKey}`,
      failureReason: null,
    };
  }
}

let testProviderOverride: RefundProvider | null | undefined;

export const setRefundProviderForTests = (
  provider: RefundProvider | null | undefined,
): void => {
  if (env.NODE_ENV !== "test") {
    throw new Error(
      "Test refund provider can only be configured in test mode",
    );
  }

  testProviderOverride = provider;
};

const getRefundProvider = (): RefundProvider | null => {
  if (testProviderOverride !== undefined) {
    return testProviderOverride;
  }

  if (env.NODE_ENV === "test") {
    return new SimulatedRefundProvider();
  }

  return null;
};

const toCents = (value: string): bigint => {
  const normalized = value.trim();

  if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
    throw new Error(`Invalid refund amount: ${value}`);
  }

  const parts = normalized.split(".");
  const whole = parts[0] ?? "0";
  const fraction = parts[1] ?? "";

  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
};

const withProviderTimeout = async (
  provider: RefundProvider,
  input: {
    refundId: string;
    orderId: string;
    amount: string;
    idempotencyKey: string;
  },
): Promise<RefundProviderResult> => {
  const controller = new AbortController();

  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      provider.refund({
        ...input,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `Refund provider timed out after ${PROVIDER_TIMEOUT_MS}ms`,
            ),
          );
        }, PROVIDER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
};

/**
 * Must be called inside the transaction that cancels an order
 * or handles a successful payment webhook for a cancelled order.
 */
export const createRefundRequest = async (
  client: PoolClient,
  orderId: string,
  amount: string,
): Promise<RefundRow> => {
  const inserted = await client.query<RefundRow>(
    `
      INSERT INTO refunds (
        order_id,
        amount,
        status
      )
      VALUES ($1, $2, 'PENDING')
      ON CONFLICT (order_id) DO NOTHING
      RETURNING
        id,
        order_id,
        amount::text AS amount,
        status,
        attempt_count,
        lease_expires_at,
        lease_token
    `,
    [orderId, amount],
  );

  if (inserted.rows[0]) {
    return inserted.rows[0];
  }

  const existing = await client.query<RefundRow>(
    `
      SELECT
        id,
        order_id,
        amount::text AS amount,
        status,
        attempt_count,
        lease_expires_at,
        lease_token
      FROM refunds
      WHERE order_id = $1
      FOR UPDATE
    `,
    [orderId],
  );

  const refund = existing.rows[0];

  if (!refund) {
    throw new Error(
      `Refund record could not be retrieved for order ${orderId}`,
    );
  }

  if (toCents(refund.amount) !== toCents(amount)) {
    throw new Error(
      `Existing refund amount does not match order ${orderId}`,
    );
  }

  return refund;
};

const markManualReview = async (
  refundId: string,
  leaseToken: string,
  reason: string,
): Promise<void> => {
  await pool.query(
    `
      UPDATE refunds
      SET status = 'REQUIRES_MANUAL_REVIEW',
          lease_expires_at = NULL,
          lease_token = NULL,
          failure_reason = $3,
          updated_at = NOW()
      WHERE id = $1
        AND lease_token = $2
        AND status = 'PROCESSING'
    `,
    [refundId, leaseToken, reason],
  );
};

/**
 * Claims and processes one committed refund.
 *
 * Each attempt gets a fresh fencing token. A worker can only
 * persist a provider result while it still owns that token.
 *
 * The provider idempotency key remains the stable refund ID,
 * not the per-attempt fencing token.
 */
export const processRefund = async (
  refundId: string,
): Promise<void> => {
  const provider = getRefundProvider();
  const client = await pool.connect();

  let refund: RefundRow | undefined;
  let leaseToken: string | undefined;

  try {
    await client.query("BEGIN");

    const result = await client.query<RefundRow>(
      `
        SELECT
          id,
          order_id,
          amount::text AS amount,
          status,
          attempt_count,
          lease_expires_at,
          lease_token
        FROM refunds
        WHERE id = $1
        FOR UPDATE
      `,
      [refundId],
    );

    const current = result.rows[0];

    if (!current) {
      throw new Error(`Refund ${refundId} was not found`);
    }

    if (
      current.status === "SUCCEEDED" ||
      current.status === "FAILED" ||
      current.status === "REQUIRES_MANUAL_REVIEW"
    ) {
      await client.query("COMMIT");
      return;
    }

    const leaseIsActive =
      current.status === "PROCESSING" &&
      current.lease_expires_at !== null &&
      new Date(current.lease_expires_at).getTime() > Date.now();

    if (leaseIsActive) {
      await client.query("COMMIT");
      return;
    }

    const orderResult = await client.query<{
      status: string;
      payment_status: string;
    }>(
      `
        SELECT status, payment_status
        FROM orders
        WHERE id = $1
      `,
      [current.order_id],
    );

    const order = orderResult.rows[0];

    if (
      !order ||
      order.status !== "CANCELLED" ||
      order.payment_status !== "PAID"
    ) {
      await client.query(
        `
          UPDATE refunds
          SET status = 'REQUIRES_MANUAL_REVIEW',
              lease_expires_at = NULL,
              lease_token = NULL,
              failure_reason = $2,
              updated_at = NOW()
          WHERE id = $1
        `,
        [
          current.id,
          !order
            ? "Refund references an order that does not exist"
            : `Order is not eligible for automatic refund: status=${order.status}, payment_status=${order.payment_status}`,
        ],
      );

      await client.query("COMMIT");
      return;
    }

    if (!provider) {
      await client.query(
        `
          UPDATE refunds
          SET status = 'REQUIRES_MANUAL_REVIEW',
              provider = 'none',
              lease_expires_at = NULL,
              lease_token = NULL,
              failure_reason = $2,
              updated_at = NOW()
          WHERE id = $1
        `,
        [
          current.id,
          "No real payment refund provider is configured",
        ],
      );

      await client.query("COMMIT");
      return;
    }

    if (
      current.status === "PROCESSING" &&
      !provider.supportsIdempotency
    ) {
      await client.query(
        `
          UPDATE refunds
          SET status = 'REQUIRES_MANUAL_REVIEW',
              lease_expires_at = NULL,
              lease_token = NULL,
              failure_reason = $2,
              updated_at = NOW()
          WHERE id = $1
            AND status = 'PROCESSING'
        `,
        [
          current.id,
          "Previous provider outcome is unknown and safe retry is not guaranteed",
        ],
      );

      await client.query("COMMIT");
      return;
    }

    if (current.attempt_count >= MAX_ATTEMPTS) {
      await client.query(
        `
          UPDATE refunds
          SET status = 'REQUIRES_MANUAL_REVIEW',
              lease_expires_at = NULL,
              lease_token = NULL,
              failure_reason = $2,
              updated_at = NOW()
          WHERE id = $1
        `,
        [
          current.id,
          `Automatic refund retry limit of ${MAX_ATTEMPTS} reached`,
        ],
      );

      await client.query("COMMIT");
      return;
    }

    leaseToken = randomUUID();

    const claimed = await client.query<RefundRow>(
      `
        UPDATE refunds
        SET status = 'PROCESSING',
            provider = $2,
            attempt_count = attempt_count + 1,
            last_attempt_at = NOW(),
            lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'),
            lease_token = $4,
            next_attempt_at = NOW(),
            failure_reason = NULL,
            updated_at = NOW()
        WHERE id = $1
        RETURNING
          id,
          order_id,
          amount::text AS amount,
          status,
          attempt_count,
          lease_expires_at,
          lease_token
      `,
      [
        current.id,
        provider.name,
        REFUND_LEASE_MS,
        leaseToken,
      ],
    );

    refund = claimed.rows[0];

    if (!refund) {
      throw new Error(`Refund ${current.id} could not be claimed`);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  if (!provider || !refund || !leaseToken) {
    return;
  }

  let providerResult: RefundProviderResult;

  try {
    providerResult = await withProviderTimeout(provider, {
      refundId: refund.id,
      orderId: refund.order_id,
      amount: refund.amount,
      idempotencyKey: refund.id,
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : String(error);

    if (
      !provider.supportsIdempotency ||
      refund.attempt_count >= MAX_ATTEMPTS
    ) {
      await markManualReview(
        refund.id,
        leaseToken,
        `Provider outcome is unknown. Automatic retry stopped: ${reason}`,
      );
      return;
    }

    // A timeout or connection error does not prove that the provider
    // failed. Retry only with the same stable provider idempotency key.
    await pool.query(
      `
        UPDATE refunds
        SET status = 'PENDING',
            lease_expires_at = NULL,
            lease_token = NULL,
            next_attempt_at = NOW() + INTERVAL '30 seconds',
            failure_reason = $3,
            updated_at = NOW()
        WHERE id = $1
          AND status = 'PROCESSING'
          AND lease_token = $2
      `,
      [
        refund.id,
        leaseToken,
        `Provider outcome unknown; retry scheduled with the same idempotency key: ${reason}`,
      ],
    );

    return;
  }

  const completionClient = await pool.connect();

  try {
    await completionClient.query("BEGIN");

    const locked = await completionClient.query<RefundRow>(
      `
        SELECT
          id,
          order_id,
          amount::text AS amount,
          status,
          attempt_count,
          lease_expires_at,
          lease_token
        FROM refunds
        WHERE id = $1
        FOR UPDATE
      `,
      [refund.id],
    );

    const current = locked.rows[0];

    // Fencing check: a newer attempt may now own this refund.
    if (
      !current ||
      current.status !== "PROCESSING" ||
      current.lease_token !== leaseToken
    ) {
      await completionClient.query("ROLLBACK");
      return;
    }

    if (providerResult.success) {
      const completed = await completionClient.query<{ order_id: string }>(
        `
          UPDATE refunds
          SET status = 'SUCCEEDED',
              provider_ref = $3,
              failure_reason = NULL,
              lease_expires_at = NULL,
              lease_token = NULL,
              completed_at = NOW(),
              updated_at = NOW()
          WHERE id = $1
            AND status = 'PROCESSING'
            AND lease_token = $2
          RETURNING order_id
        `,
        [refund.id, leaseToken, providerResult.providerRef],
      );

      const completedRefund = completed.rows[0];

      if (!completedRefund) {
        throw new Error(
          `Refund ${refund.id} lost its lease before completion`,
        );
      }

      const orderUpdate = await completionClient.query(
        `
          UPDATE orders
          SET payment_status = 'REFUNDED',
              updated_at = NOW()
          WHERE id = $1
            AND payment_status = 'PAID'
            AND status = 'CANCELLED'
        `,
        [completedRefund.order_id],
      );

      if (orderUpdate.rowCount !== 1) {
        const orderState = await completionClient.query<{
          status: string;
          payment_status: string;
        }>(
          `
            SELECT status, payment_status
            FROM orders
            WHERE id = $1
          `,
          [completedRefund.order_id],
        );

        const order = orderState.rows[0];

        // Accept an already reconciled order. Any other state mismatch
        // rolls back the refund completion so recovery can reconcile it.
        if (
          !order ||
          order.status !== "CANCELLED" ||
          order.payment_status !== "REFUNDED"
        ) {
          throw new Error(
            `Refund ${refund.id} succeeded at provider but order ${completedRefund.order_id} could not be reconciled`,
          );
        }
      }
    } else {
      await completionClient.query(
        `
          UPDATE refunds
          SET status = 'FAILED',
              provider_ref = $3,
              failure_reason = $4,
              lease_expires_at = NULL,
              lease_token = NULL,
              updated_at = NOW()
          WHERE id = $1
            AND status = 'PROCESSING'
            AND lease_token = $2
        `,
        [
          refund.id,
          leaseToken,
          providerResult.providerRef,
          providerResult.failureReason ?? "Provider rejected refund",
        ],
      );
    }

    await completionClient.query("COMMIT");
  } catch (error) {
    await completionClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    completionClient.release();
  }
};


/**
 * Periodic recovery sweep.
 *
 * The query discovers candidates; processRefund() performs the
 * authoritative row-lock and lease claim. The return value is
 * the number of candidates attempted, provided every attempt
 * completes without an unexpected error.
 */
export const recoverPendingRefunds = async (
  batchSize = 25,
): Promise<number> => {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("Refund recovery batch size must be between 1 and 100");
  }

  const result = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM refunds
      WHERE (
        status = 'PENDING'
        AND next_attempt_at <= NOW()
      )
      OR (
        status = 'PROCESSING'
        AND lease_expires_at <= NOW()
      )
      ORDER BY created_at
      LIMIT $1
    `,
    [batchSize],
  );

  const outcomes = await Promise.allSettled(
    result.rows.map((row) => processRefund(row.id)),
  );

  const failures = outcomes.flatMap((outcome, index) => {
    if (outcome.status === "fulfilled") {
      return [];
    }

    const refund = result.rows[index];

    return [
        new Error(
            `Refund recovery failed for ${refund?.id ?? "unknown refund"}`,
            { cause: outcome.reason },
        ),
    ];
  });

  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `${failures.length} of ${result.rows.length} refund recovery attempts failed`,
    );
  }

  return result.rows.length;
};