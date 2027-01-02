
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

if (!process.env.TEST_DATABASE_URL) {
  throw new Error("TEST_DATABASE_URL is missing from .env");
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.REDIS_URL =
  process.env.TEST_REDIS_URL ?? "redis://localhost:6380/1";
process.env.NODE_ENV = "test";
process.env.EVAL_ENABLED = "true";
process.env.JWT_SECRET = "tomato-live-test-jwt-secret-at-least-32-characters";
process.env.WEBHOOK_SECRET =
  "tomato-live-test-webhook-secret-at-least-32-characters";

const { buildApp } = await import("../src/app.js");
const { pool } = await import("../src/common/database.js");
const { redis } = await import("../src/common/redis.js");
const {
  processRefund,
  recoverPendingRefunds,
  setRefundProviderForTests,
} = await import("../src/payments/refund-service.js");

const app = await buildApp({ logger: false });
const testAddress = await app.listen({
  port: 0,
  host: "127.0.0.1",
});

let customer: { id: string; token: string };
let restaurant: { id: string; token: string };
let rider: { id: string; token: string; capacity: number };
let createdOrderId: string;
let createdOrderTotal: number;

const webhookSecret = "tomato-live-test-webhook-secret-at-least-32-characters";

async function createRefundTestOrder() {
  assert.ok(customer?.token, "Customer token is missing");
  assert.ok(restaurant?.id, "Restaurant ID is missing");

  const response = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: {
      authorization: `Bearer ${customer.token}`,
      "idempotency-key": `refund-test-${randomUUID()}`,
    },
    payload: {
      restaurant_id: restaurant.id,
      items: [
        {
          name: "Refund Integration Meal",
          price: 150,
          qty: 2,
        },
      ],
      delivery: {
        lat: 25.6093,
        lng: 85.1376,
      },
    },
  });

  assert.equal(response.statusCode, 201, response.body);

  const body = response.json();
  const order = body.order ?? body;

  assert.ok(order.id);
  assert.ok(Number.isFinite(Number(order.total)));

  return {
    id: order.id as string,
    total: Number(order.total),
  };
}

async function sendSuccessfulPaymentWebhook(
  orderId: string,
  amount: number,
  eventId = `refund-payment-${randomUUID()}`,
) {
  const timestamp = Math.floor(Date.now() / 1000);

  const body = JSON.stringify({
    id: eventId,
    type: "payment.succeeded",
    data: {
      order_id: orderId,
      amount,
    },
  });

  const signature = `t=${timestamp},v1=${createHmac("sha256", webhookSecret)
    .update(`${timestamp}.`)
    .update(Buffer.from(body))
    .digest("hex")}`;

  return app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": signature,
    },
    payload: body,
  });
}

after(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
});

// -----------------------------------------------------------------------------
// Health and evaluation actor tests
// -----------------------------------------------------------------------------

test("GET /health returns service health", async () => {
  const response = await app.inject({
    method: "GET",
    url: "/health",
  });

  assert.equal(response.statusCode, 200);

  const body = response.json();

  assert.equal(body.status, "ok");
  assert.equal(body.service, "tomato-live");
});

test("evaluation actors can be created", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/api/eval/actors",
    payload: {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: {
        lat: 25.6093,
        lng: 85.1376,
      },
      rider_capacity: 2,
    },
  });

  assert.ok(
    [200, 201].includes(response.statusCode),
    `Unexpected response: ${response.statusCode} ${response.body}`,
  );

  const body = response.json();

  assert.ok(Array.isArray(body.customers));
  assert.ok(Array.isArray(body.restaurants));
  assert.ok(Array.isArray(body.riders));

  assert.equal(body.customers.length, 1);
  assert.equal(body.restaurants.length, 1);
  assert.equal(body.riders.length, 1);

  customer = body.customers[0];
  restaurant = body.restaurants[0];
  rider = body.riders[0];

  assert.ok(customer.id);
  assert.ok(customer.token);
  assert.ok(restaurant.id);
  assert.ok(restaurant.token);
  assert.ok(rider.token);
});

// -----------------------------------------------------------------------------
// Order creation and payment webhook tests
// -----------------------------------------------------------------------------

test("POST /api/orders creates an order and enforces idempotency", async () => {
  assert.ok(customer?.token, "Customer actor was not initialized");
  assert.ok(restaurant?.id, "Restaurant actor was not initialized");

  const idempotencyKey = `integration-${randomUUID()}`;

  const payload = {
    restaurant_id: restaurant.id,
    items: [
      {
        name: "Integration Test Meal",
        price: 150,
        qty: 2,
      },
    ],
    delivery: {
      lat: 25.6093,
      lng: 85.1376,
    },
  };

  const firstResponse = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: {
      authorization: `Bearer ${customer.token}`,
      "idempotency-key": idempotencyKey,
    },
    payload,
  });

  assert.equal(firstResponse.statusCode, 201, firstResponse.body);

  const firstBody = firstResponse.json();
  const firstOrder = firstBody.order ?? firstBody;

  assert.ok(firstOrder.id);
  assert.ok(firstOrder.status);
  assert.ok(firstOrder.total !== undefined);

  createdOrderId = firstOrder.id;
  createdOrderTotal = Number(firstOrder.total);

  assert.ok(Number.isFinite(createdOrderTotal));

  const duplicateResponse = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: {
      authorization: `Bearer ${customer.token}`,
      "idempotency-key": idempotencyKey,
    },
    payload,
  });

  assert.equal(duplicateResponse.statusCode, 200, duplicateResponse.body);

  const duplicateBody = duplicateResponse.json();
  const duplicateOrder = duplicateBody.order ?? duplicateBody;

  assert.equal(duplicateOrder.id, createdOrderId);

  const conflictingResponse = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: {
      authorization: `Bearer ${customer.token}`,
      "idempotency-key": idempotencyKey,
    },
    payload: {
      ...payload,
      items: [
        {
          name: "Different Meal",
          price: 200,
          qty: 1,
        },
      ],
    },
  });

  assert.equal(conflictingResponse.statusCode, 422, conflictingResponse.body);
  assert.equal(conflictingResponse.json().error.code, "IDEMPOTENCY_KEY_REUSED");
});

test("restaurant cannot accept an order while payment is pending", async () => {
  assert.ok(createdOrderId, "Order was not created");

  const response = await app.inject({
    method: "POST",
    url: `/api/orders/${createdOrderId}/status`,
    headers: {
      authorization: `Bearer ${restaurant.token}`,
    },
    payload: {
      status: "ACCEPTED",
    },
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, "PAYMENT_PENDING");
});

test("payment webhook rejects invalid signatures", async () => {
  const timestamp = Math.floor(Date.now() / 1000);

  const body = JSON.stringify({
    id: `invalid-${randomUUID()}`,
    type: "payment.succeeded",
    data: {
      order_id: createdOrderId,
      amount: createdOrderTotal,
    },
  });

  const response = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": `t=${timestamp},v1=${"0".repeat(64)}`,
    },
    payload: body,
  });

  assert.equal(response.statusCode, 401);
  assert.equal(response.json().error.code, "INVALID_WEBHOOK_SIGNATURE");
});

test("payment webhook validates timestamps, amounts and event idempotency", async () => {
  const eventId = `payment-${randomUUID()}`;
  const timestamp = Math.floor(Date.now() / 1000);

  const sign = (body: string, time: number) =>
    `t=${time},v1=${createHmac("sha256", webhookSecret)
      .update(`${time}.`)
      .update(Buffer.from(body))
      .digest("hex")}`;

  const body = JSON.stringify({
    id: eventId,
    type: "payment.succeeded",
    data: {
      order_id: createdOrderId,
      amount: createdOrderTotal,
    },
  });

  const headers = {
    "content-type": "application/json",
    "x-signature": sign(body, timestamp),
  };

  const first = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers,
    payload: body,
  });

  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().received, true);
  assert.equal(first.json().payment_status, "PAID");

  const duplicate = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers,
    payload: body,
  });

  assert.equal(duplicate.statusCode, 200, duplicate.body);
  assert.equal(duplicate.json().duplicate, true);

  const conflictingBody = JSON.stringify({
    id: eventId,
    type: "payment.failed",
    data: {
      order_id: createdOrderId,
      amount: createdOrderTotal,
    },
  });

  const conflict = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": sign(conflictingBody, timestamp),
    },
    payload: conflictingBody,
  });

  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error.code, "WEBHOOK_ID_REUSED");

  const staleTimestamp = timestamp - 301;

  const stale = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": sign(body, staleTimestamp),
    },
    payload: body,
  });

  assert.equal(stale.statusCode, 401);
  assert.equal(stale.json().error.code, "WEBHOOK_TIMESTAMP_EXPIRED");

  const wrongAmountBody = JSON.stringify({
    id: `wrong-amount-${randomUUID()}`,
    type: "payment.succeeded",
    data: {
      order_id: createdOrderId,
      amount: createdOrderTotal + 1,
    },
  });

  const wrongAmount = await app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": sign(wrongAmountBody, timestamp),
    },
    payload: wrongAmountBody,
  });

  assert.equal(wrongAmount.statusCode, 409);
  assert.equal(wrongAmount.json().error.code, "PAYMENT_AMOUNT_MISMATCH");

  const result = await pool.query(
    "SELECT payment_status FROM orders WHERE id = $1",
    [createdOrderId],
  );

  assert.equal(result.rows[0].payment_status, "PAID");
});

// -----------------------------------------------------------------------------
// Refund integration tests
// -----------------------------------------------------------------------------

async function createPaidCancelledRefundTestOrder() {
  const order = await createRefundTestOrder();

  const paymentResponse = await sendSuccessfulPaymentWebhook(
    order.id,
    order.total,
  );

  assert.equal(paymentResponse.statusCode, 200, paymentResponse.body);

  const cancellation = await pool.query(
    `
      UPDATE orders
      SET status = 'CANCELLED'
      WHERE id = $1
        AND payment_status = 'PAID'
      RETURNING id
    `,
    [order.id],
  );

  assert.equal(
    cancellation.rowCount,
    1,
    "Could not prepare a paid, cancelled refund test order",
  );

  return order;
}

test("paid order cancellation creates and processes exactly one refund", async () => {
  const order = await createRefundTestOrder();

  const paymentResponse = await sendSuccessfulPaymentWebhook(
    order.id,
    order.total,
  );

  assert.equal(paymentResponse.statusCode, 200, paymentResponse.body);

  const paidOrder = await pool.query(
    "SELECT payment_status FROM orders WHERE id = $1",
    [order.id],
  );

  assert.equal(paidOrder.rows[0]?.payment_status, "PAID");

  const cancellationResponse = await app.inject({
    method: "POST",
    url: `/api/orders/${order.id}/status`,
    headers: {
      authorization: `Bearer ${customer.token}`,
    },
    payload: {
      status: "CANCELLED",
    },
  });

  assert.equal(cancellationResponse.statusCode, 200, cancellationResponse.body);

  const result = await pool.query(
    `
      SELECT
        o.status AS order_status,
        o.payment_status,
        r.id AS refund_id,
        r.amount::text AS refund_amount,
        r.status AS refund_status,
        r.provider_ref
      FROM orders o
      LEFT JOIN refunds r ON r.order_id = o.id
      WHERE o.id = $1
    `,
    [order.id],
  );

  assert.equal(result.rowCount, 1);

  const row = result.rows[0];
  assert.ok(row, "Order/refund query returned no row");

  assert.equal(row.order_status, "CANCELLED");
  assert.equal(row.payment_status, "REFUNDED");
  assert.ok(row.refund_id);
  assert.equal(Number(row.refund_amount), order.total);
  assert.equal(row.refund_status, "SUCCEEDED");
  assert.ok(String(row.provider_ref).startsWith("test-refund-"));

  const count = await pool.query(
    "SELECT COUNT(*)::int AS count FROM refunds WHERE order_id = $1",
    [order.id],
  );

  assert.equal(count.rows[0]?.count, 1);
});

test("payment received after cancellation creates and processes a refund", async () => {
  const order = await createRefundTestOrder();

  const cancellationResponse = await app.inject({
    method: "POST",
    url: `/api/orders/${order.id}/status`,
    headers: {
      authorization: `Bearer ${customer.token}`,
    },
    payload: {
      status: "CANCELLED",
    },
  });

  assert.equal(cancellationResponse.statusCode, 200, cancellationResponse.body);

  const beforePayment = await pool.query(
    `
      SELECT
        o.status,
        o.payment_status,
        COUNT(r.id)::int AS refund_count
      FROM orders o
      LEFT JOIN refunds r ON r.order_id = o.id
      WHERE o.id = $1
      GROUP BY o.id
    `,
    [order.id],
  );

  assert.equal(beforePayment.rows[0]?.status, "CANCELLED");
  assert.equal(beforePayment.rows[0]?.payment_status, "PENDING");
  assert.equal(beforePayment.rows[0]?.refund_count, 0);

  const eventId = `late-payment-${randomUUID()}`;

  const paymentResponse = await sendSuccessfulPaymentWebhook(
    order.id,
    order.total,
    eventId,
  );

  assert.equal(paymentResponse.statusCode, 200, paymentResponse.body);

  const duplicateResponse = await sendSuccessfulPaymentWebhook(
    order.id,
    order.total,
    eventId,
  );

  assert.equal(duplicateResponse.statusCode, 200, duplicateResponse.body);
  assert.equal(duplicateResponse.json().duplicate, true);

  const result = await pool.query(
    `
      SELECT
        o.status AS order_status,
        o.payment_status,
        r.id AS refund_id,
        r.amount::text AS refund_amount,
        r.status AS refund_status,
        r.provider_ref
      FROM orders o
      LEFT JOIN refunds r ON r.order_id = o.id
      WHERE o.id = $1
    `,
    [order.id],
  );

  assert.equal(result.rowCount, 1);

  const row = result.rows[0];
  assert.ok(row, "Order/refund query returned no row");

  assert.equal(row.order_status, "CANCELLED");
  assert.equal(row.payment_status, "REFUNDED");
  assert.ok(row.refund_id);
  assert.equal(Number(row.refund_amount), order.total);
  assert.equal(row.refund_status, "SUCCEEDED");
  assert.ok(String(row.provider_ref).startsWith("test-refund-"));

  const count = await pool.query(
    "SELECT COUNT(*)::int AS count FROM refunds WHERE order_id = $1",
    [order.id],
  );

  assert.equal(count.rows[0]?.count, 1);
});

// Concurrent calls must not cause multiple provider attempts for one refund.
test("concurrent refund processing executes exactly one provider attempt", async () => {
  const order = await createPaidCancelledRefundTestOrder();

  const inserted = await pool.query(
    `
      INSERT INTO refunds (order_id, amount, status)
      VALUES ($1, $2, 'PENDING')
      RETURNING id
    `,
    [order.id, order.total],
  );

  const refundId = inserted.rows[0]?.id as string;

  assert.ok(refundId, "Refund was not inserted");

  await Promise.all(
    Array.from({ length: 12 }, () => processRefund(refundId)),
  );

  const result = await pool.query(
    `
      SELECT
        status,
        attempt_count,
        provider_ref,
        lease_expires_at
      FROM refunds
      WHERE id = $1
    `,
    [refundId],
  );

  assert.equal(result.rowCount, 1);

  const refund = result.rows[0];

  assert.equal(refund.status, "SUCCEEDED");
  assert.equal(refund.attempt_count, 1);
  assert.ok(String(refund.provider_ref).startsWith("test-refund-"));
  assert.equal(refund.lease_expires_at, null);

  const count = await pool.query(
    "SELECT COUNT(*)::int AS count FROM refunds WHERE order_id = $1",
    [order.id],
  );

  assert.equal(count.rows[0]?.count, 1);
});

// Expired PROCESSING leases must be picked up by the recovery sweep.
test("refund recovery reprocesses a refund with an expired lease", async () => {
  const order = await createPaidCancelledRefundTestOrder();

  const inserted = await pool.query(
    `
      INSERT INTO refunds (
        order_id,
        amount,
        status,
        provider,
        attempt_count,
        lease_expires_at,
        next_attempt_at,
        last_attempt_at
      )
      VALUES (
        $1,
        $2,
        'PROCESSING',
        'simulated-test',
        1,
        NOW() - INTERVAL '10 seconds',
        NOW() - INTERVAL '10 seconds',
        NOW() - INTERVAL '20 seconds'
      )
      RETURNING id
    `,
    [order.id, order.total],
  );

  const refundId = inserted.rows[0]?.id as string;

  assert.ok(refundId, "Refund was not inserted");

  const recoveredCount = await recoverPendingRefunds();

  assert.ok(
    recoveredCount >= 1,
    `Expected at least one recovered refund, got ${recoveredCount}`,
  );

  const result = await pool.query(
    `
      SELECT
        status,
        attempt_count,
        provider_ref,
        lease_expires_at
      FROM refunds
      WHERE id = $1
    `,
    [refundId],
  );

  assert.equal(result.rowCount, 1);

  const refund = result.rows[0];

  assert.equal(refund.status, "SUCCEEDED");
  assert.equal(refund.attempt_count, 2);
  assert.ok(String(refund.provider_ref).startsWith("test-refund-"));
  assert.equal(refund.lease_expires_at, null);

  const orderResult = await pool.query(
    "SELECT payment_status FROM orders WHERE id = $1",
    [order.id],
  );

  assert.equal(orderResult.rows[0]?.payment_status, "REFUNDED");
});

test("stale refund worker cannot overwrite a newer worker's result", async () => {
  const order = await createPaidCancelledRefundTestOrder();

  const inserted = await pool.query(
    `
      INSERT INTO refunds (order_id, amount, status)
      VALUES ($1, $2, 'PENDING')
      RETURNING id
    `,
    [order.id, order.total],
  );

  const refundId = inserted.rows[0]?.id as string;

  assert.ok(refundId, "Refund was not inserted");

  let releaseFirstProvider!: (
    result: {
      success: boolean;
      providerRef: string | null;
      failureReason: string | null;
    },
  ) => void;

  let notifyFirstProviderStarted!: () => void;

  const firstProviderStarted = new Promise<void>((resolve) => {
    notifyFirstProviderStarted = resolve;
  });

  const firstProviderResult = new Promise<{
    success: boolean;
    providerRef: string | null;
    failureReason: string | null;
  }>((resolve) => {
    releaseFirstProvider = resolve;
  });

  let providerCalls = 0;

  setRefundProviderForTests({
    name: "controlled-test",
    supportsIdempotency: true,

    async refund() {
      providerCalls++;

      if (providerCalls === 1) {
        notifyFirstProviderStarted();
        return firstProviderResult;
      }

      return {
        success: true,
        providerRef: "test-refund-newer-attempt",
        failureReason: null,
      };
    },
  });

  try {
    // Worker A claims the refund and waits for its provider response.
    const firstAttempt = processRefund(refundId);

    await firstProviderStarted;

    // Simulate Worker A's lease expiring.
    const expired = await pool.query(
      `
        UPDATE refunds
        SET lease_expires_at = NOW() - INTERVAL '1 second'
        WHERE id = $1
          AND status = 'PROCESSING'
      `,
      [refundId],
    );

    assert.equal(expired.rowCount, 1);

    // Worker B claims the expired refund and completes it.
    await processRefund(refundId);

    // Worker A finally receives its old provider response.
    releaseFirstProvider({
      success: true,
      providerRef: "test-refund-stale-attempt",
      failureReason: null,
    });

    await firstAttempt;

    const result = await pool.query(
      `
        SELECT
          r.status AS refund_status,
          r.attempt_count,
          r.provider_ref,
          r.lease_token,
          r.lease_expires_at,
          o.payment_status
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        WHERE r.id = $1
      `,
      [refundId],
    );

    assert.equal(result.rowCount, 1);

    const refund = result.rows[0];

    assert.equal(refund.refund_status, "SUCCEEDED");
    assert.equal(refund.attempt_count, 2);
    assert.equal(
      refund.provider_ref,
      "test-refund-newer-attempt",
    );
    assert.equal(refund.lease_token, null);
    assert.equal(refund.lease_expires_at, null);
    assert.equal(refund.payment_status, "REFUNDED");
    assert.equal(providerCalls, 2);
  } finally {
    // Never leave the first provider promise hanging if an assertion fails.
    releaseFirstProvider({
      success: true,
      providerRef: "test-refund-stale-attempt",
      failureReason: null,
    });

    setRefundProviderForTests(undefined);
  }
});

// -----------------------------------------------------------------------------
// Order authorization and support tests
// -----------------------------------------------------------------------------

test("GET /api/orders/:id enforces role ownership", async () => {
  assert.ok(createdOrderId, "Order was not created");
  assert.ok(customer?.token, "Customer token is missing");
  assert.ok(restaurant?.token, "Restaurant token is missing");
  assert.ok(rider?.token, "Rider token is missing");

  const secondActorResponse = await app.inject({
    method: "POST",
    url: "/api/eval/actors",
    payload: {
      riders: 0,
      restaurants: 0,
      customers: 1,
      near: { lat: 25.6093, lng: 85.1376 },
      rider_capacity: 1,
    },
  });

  assert.equal(secondActorResponse.statusCode, 201);
  const secondCustomer = secondActorResponse.json().customers[0];
  assert.ok(secondCustomer?.token);

  const ownerResponse = await app.inject({
    method: "GET",
    url: `/api/orders/${createdOrderId}`,
    headers: { authorization: `Bearer ${customer.token}` },
  });

  assert.equal(ownerResponse.statusCode, 200, ownerResponse.body);
  assert.equal(ownerResponse.json().order.id, createdOrderId);
  assert.equal(ownerResponse.json().order.status, "PLACED");
  assert.equal(typeof ownerResponse.json().order.total, "number");
  assert.ok(ownerResponse.json().order.restaurant);
  assert.ok(ownerResponse.json().order.delivery);

  const otherCustomerResponse = await app.inject({
    method: "GET",
    url: `/api/orders/${createdOrderId}`,
    headers: { authorization: `Bearer ${secondCustomer.token}` },
  });

  assert.equal(otherCustomerResponse.statusCode, 404);
  assert.equal(
    otherCustomerResponse.json().error.code,
    "ORDER_ACCESS_NOT_FOUND",
  );

  const restaurantResponse = await app.inject({
    method: "GET",
    url: `/api/orders/${createdOrderId}`,
    headers: { authorization: `Bearer ${restaurant.token}` },
  });

  assert.equal(restaurantResponse.statusCode, 200);

  const unassignedRiderResponse = await app.inject({
    method: "GET",
    url: `/api/orders/${createdOrderId}`,
    headers: { authorization: `Bearer ${rider.token}` },
  });

  assert.equal(unassignedRiderResponse.statusCode, 404);

  const invalidIdResponse = await app.inject({
    method: "GET",
    url: "/api/orders/not-a-uuid",
    headers: { authorization: `Bearer ${customer.token}` },
  });

  assert.equal(invalidIdResponse.statusCode, 400);

  const missingOrderResponse = await app.inject({
    method: "GET",
    url: `/api/orders/${randomUUID()}`,
    headers: { authorization: `Bearer ${customer.token}` },
  });

  assert.equal(missingOrderResponse.statusCode, 404);
});

test("support distinguishes an active pending offer from no available rider", async () => {
  assert.ok(createdOrderId, "Order was not created");
  assert.ok(customer?.token, "Customer token is missing");
  assert.ok(rider?.id, "Rider profile ID is missing");

  const offerId = randomUUID();
  let reservedCapacity = false;

  try {
    await pool.query(
      `UPDATE orders
       SET status = 'READY', delay_reason = NULL
       WHERE id = $1`,
      [createdOrderId],
    );

    const withoutOffer = await app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: {
        authorization: `Bearer ${customer.token}`,
      },
      payload: {
        order_id: createdOrderId,
        question: "Why is my order delayed?",
      },
    });

    assert.equal(withoutOffer.statusCode, 200, withoutOffer.body);
    assert.equal(
      withoutOffer.json().delay_reason,
      "no_rider_available",
      withoutOffer.body,
    );

    await pool.query(
      `UPDATE riders
       SET reserved_load = reserved_load + 1
       WHERE id = $1`,
      [rider.id],
    );
    reservedCapacity = true;

    await pool.query(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', NOW() + INTERVAL '30 seconds')`,
      [offerId, createdOrderId, rider.id],
    );

    const withOffer = await app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: {
        authorization: `Bearer ${customer.token}`,
      },
      payload: {
        order_id: createdOrderId,
        question: "Why is my order delayed?",
      },
    });

    assert.equal(withOffer.statusCode, 200, withOffer.body);
    assert.notEqual(
      withOffer.json().delay_reason,
      "no_rider_available",
      withOffer.body,
    );
  } finally {
    await pool.query("DELETE FROM offers WHERE id = $1", [offerId]);

    if (reservedCapacity) {
      await pool.query(
        `UPDATE riders
         SET reserved_load = GREATEST(reserved_load - 1, 0)
         WHERE id = $1`,
        [rider.id],
      );
    }

    await pool.query(
      `UPDATE orders
       SET status = 'PLACED', delay_reason = NULL
       WHERE id = $1`,
      [createdOrderId],
    );
  }
});

// -----------------------------------------------------------------------------
// Server-sent events (SSE) order tracking test
// -----------------------------------------------------------------------------

test("order tracking streams an initial snapshot and live status updates", async () => {
  assert.ok(createdOrderId, "Order was not created");
  assert.ok(customer?.token, "Customer token is missing");
  assert.ok(restaurant?.token, "Restaurant token is missing");

  const url = `${testAddress}/api/orders/${createdOrderId}/track`;

  const unauthorized = await fetch(url);

  assert.equal(unauthorized.status, 401);

  const controller = new AbortController();

  try {
    const response = await fetch(url, {
      headers: {
        authorization: `Bearer ${customer.token}`,
      },
      signal: controller.signal,
    });

    assert.equal(response.status, 200);
    assert.match(
      response.headers.get("content-type") ?? "",
      /text\/event-stream/,
    );

    assert.ok(response.body, "SSE response body is missing");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";

    const readEvent = async (): Promise<Record<string, any>> => {
      while (true) {
        const separator = buffer.indexOf("\n\n");

        if (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);

          const dataLine = frame
            .split("\n")
            .find((line) => line.startsWith("data: "));

          if (dataLine) {
            return JSON.parse(dataLine.slice(6));
          }

          continue;
        }

        let timeout: ReturnType<typeof setTimeout> | undefined;

        try {
          const result = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(
                () => reject(new Error("Timed out waiting for SSE event")),
                5000,
              );
            }),
          ]);

          if (timeout) clearTimeout(timeout);

          assert.equal(result.done, false, "SSE stream closed unexpectedly");

          buffer += decoder.decode(result.value, { stream: true });
        } catch (error) {
          if (timeout) clearTimeout(timeout);
          throw error;
        }
      }
    };

    const snapshot = await readEvent();

    assert.equal(snapshot.type, "snapshot");
    assert.equal(snapshot.order.id, createdOrderId);
    assert.equal(snapshot.order.status, "PLACED");
    assert.equal(snapshot.order.payment_status, "PAID");

    const updateResponse = await app.inject({
      method: "POST",
      url: `/api/orders/${createdOrderId}/status`,
      headers: {
        authorization: `Bearer ${restaurant.token}`,
      },
      payload: {
        status: "ACCEPTED",
      },
    });

    assert.equal(updateResponse.statusCode, 200, updateResponse.body);

    const update = await readEvent();

    assert.equal(update.type, "status");
    assert.equal(update.order.id, createdOrderId);
    assert.equal(update.order.status, "ACCEPTED");

    assert.ok(snapshot.eta);
    assert.equal(snapshot.eta.available, false);

    assert.ok(rider?.id, "Rider ID is missing");
    assert.ok(rider?.token, "Rider token is missing");

    const assignment = await pool.query(
      `
        UPDATE orders
        SET rider_id = $2
        WHERE id = $1
          AND rider_id IS NULL
        RETURNING id
      `,
      [createdOrderId, rider.id],
    );

    assert.equal(assignment.rowCount, 1);

    await pool.query(
      `
        UPDATE riders
        SET active_load = active_load + 1,
            online = TRUE,
            last_seen_at = NOW()
        WHERE id = $1
      `,
      [rider.id],
    );

    const locationResponse = await app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: {
        authorization: `Bearer ${rider.token}`,
      },
      payload: {
        lat: 25.6093,
        lng: 85.1376,
      },
    });

    assert.equal(locationResponse.statusCode, 200, locationResponse.body);

    const locationEvent = await readEvent();

    assert.equal(locationEvent.type, "rider_location");
    assert.equal(locationEvent.order_id, createdOrderId);
    assert.equal(locationEvent.rider_id, rider.id);
    assert.equal(locationEvent.location.lat, 25.6093);
    assert.equal(locationEvent.location.lng, 85.1376);

    const etaEvent = await readEvent();

    assert.equal(etaEvent.type, "eta");
    assert.equal(etaEvent.order_id, createdOrderId);
    assert.equal(etaEvent.eta.available, true);
    assert.equal(typeof etaEvent.eta.eta_minutes, "number");
    assert.ok(etaEvent.eta.eta_minutes >= 0);

    await reader.cancel();
  } finally {
    controller.abort();
  }
});