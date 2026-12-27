import "dotenv/config";
import { createHmac, randomUUID } from "node:crypto";

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, "").split("=");
    return [key, rest.join("=") || "true"];
  }),
);

const baseUrl = (args.url || `http://localhost:${process.env.PORT || 3001}`)
  .replace(/\/+$/, "");

const ridersCount = Number(args.riders || 5);
const ordersCount = Number(args.orders || 10);
const timeoutSeconds = Number(args.timeout || 180);
const allowRemote = args["allow-remote"] === "true";

const parsedUrl = new URL(baseUrl);

if (
  !["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname) &&
  !allowRemote
) {
  throw new Error(
    "Remote simulation is disabled by default. Pass --allow-remote=true only when intentionally testing a remote environment.",
  );
}

if (
  !Number.isInteger(ridersCount) ||
  ridersCount < 1 ||
  ridersCount > 100 ||
  !Number.isInteger(ordersCount) ||
  ordersCount < 1 ||
  ordersCount > 1000 ||
  !Number.isInteger(timeoutSeconds) ||
  timeoutSeconds < 30
) {
  throw new Error(
    "Use 1-100 riders, 1-1000 orders and a timeout of at least 30 seconds.",
  );
}

if (!process.env.WEBHOOK_SECRET || process.env.WEBHOOK_SECRET.length < 16) {
  throw new Error("WEBHOOK_SECRET is missing or too short in .env");
}

const near = { lat: 25.6093, lng: 85.1376 };
const customerCount = Math.min(100, ordersCount);
const restaurantCount = Math.min(100, ordersCount);
const riderCapacity = Math.min(
  20,
  Math.max(1, Math.ceil(ordersCount / Math.min(ridersCount, 50)) + 1),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(20_000),
  });

  const raw = await response.text();
  let body;

  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { raw };
  }

  if (!response.ok) {
    const error = new Error(
      `${options.method || "GET"} ${path} returned ${response.status}: ${raw}`,
    );
    error.status = response.status;
    error.body = body;
    throw error;
  }

  return body;
}

function auth(token) {
  return { authorization: `Bearer ${token}` };
}

async function eachLimit(items, limit, handler) {
  let cursor = 0;

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        await handler(items[index], index);
      }
    },
  );

  await Promise.all(workers);
}

async function createPayment(orderId) {
  const eventId = `sim-payment-${randomUUID()}`;
  const body = JSON.stringify({
    type: "payment.succeeded",
    data: { order_id: orderId },
  });

  const signature =
    "sha256=" +
    createHmac("sha256", process.env.WEBHOOK_SECRET)
      .update(Buffer.from(body))
      .digest("hex");

  await request("/api/payments/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-id": eventId,
      "x-webhook-signature": signature,
    },
    body,
  });
}

async function updateRiderLocation(rider, index) {
  const angle = (index / Math.max(1, ridersCount)) * Math.PI * 2;
  const lat = near.lat + Math.sin(angle) * 0.002;
  const lng = near.lng + Math.cos(angle) * 0.002;

  await request(`/api/riders/${rider.id}/location`, {
    method: "POST",
    headers: {
      ...auth(rider.token),
      "content-type": "application/json",
    },
    body: JSON.stringify({ lat, lng }),
  });
}

console.log(`Tomato Live simulator → ${baseUrl}`);
console.log(
  `Creating ${ridersCount} riders, ${restaurantCount} restaurants, ${customerCount} customers and ${ordersCount} orders.`,
);
console.log(`Rider capacity: ${riderCapacity}.`);

await request("/health");

const actors = await request("/api/eval/actors", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    riders: ridersCount,
    restaurants: restaurantCount,
    customers: customerCount,
    near,
    rider_capacity: riderCapacity,
  }),
});

const riders = actors.riders;
const restaurants = actors.restaurants;
const customers = actors.customers;

if (
  riders.length !== ridersCount ||
  restaurants.length !== restaurantCount ||
  customers.length !== customerCount
) {
  throw new Error("Evaluation API returned an unexpected actor count.");
}

console.log("Actors created. Publishing initial rider locations...");

await eachLimit(riders, 15, updateRiderLocation);

let locationRefreshRunning = false;

const locationTimer = setInterval(() => {
  if (locationRefreshRunning) return;
  locationRefreshRunning = true;

  void eachLimit(riders, 15, updateRiderLocation)
    .catch((error) => console.error("Rider location refresh failed:", error.message))
    .finally(() => {
      locationRefreshRunning = false;
    });
}, 5_000);

const orders = [];
const startedAt = Date.now();
let completed = 0;
let accepted = 0;

try {
  console.log("Creating orders, processing payments and restaurant acceptance...");

  await eachLimit(
    Array.from({ length: ordersCount }, (_, index) => index),
    10,
    async (index) => {
      const customer = customers[index % customers.length];
      const restaurant = restaurants[index % restaurants.length];

      const created = await request("/api/orders", {
        method: "POST",
        headers: {
          ...auth(customer.token),
          "content-type": "application/json",
          "idempotency-key": `sim-${randomUUID()}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [
            {
              name: "Simulator meal",
              price: 149,
              qty: 1 + (index % 2),
            },
          ],
          delivery: {
            lat: near.lat + 0.003,
            lng: near.lng + 0.003,
          },
        }),
      });

      const order = created.order;
      if (!order?.id) throw new Error("Order creation returned no ID.");

      await createPayment(order.id);

      await request(`/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          ...auth(restaurant.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "ACCEPTED" }),
      });

      await request(`/api/orders/${order.id}/status`, {
        method: "POST",
        headers: {
          ...auth(restaurant.token),
          "content-type": "application/json",
        },
        body: JSON.stringify({ status: "READY" }),
      });

      orders.push({
        id: order.id,
        customer,
        restaurant,
        completed: false,
      });

      if (orders.length % 10 === 0 || orders.length === ordersCount) {
        console.log(`Prepared ${orders.length}/${ordersCount} orders.`);
      }
    },
  );

  console.log("Orders are READY. Waiting for dispatch worker offers...");

  const deadline = Date.now() + timeoutSeconds * 1000;
  const handledOffers = new Set();

  while (completed < ordersCount && Date.now() < deadline) {
    await eachLimit(riders, 20, async (rider) => {
      const response = await request(`/api/riders/${rider.id}/offers`, {
        headers: auth(rider.token),
      });

      for (const offer of response.offers || []) {
        if (handledOffers.has(offer.id)) continue;
        handledOffers.add(offer.id);

        const order = orders.find((candidate) => candidate.id === offer.order_id);
        if (!order || order.completed) continue;

        try {
          await request(
            `/api/riders/${rider.id}/offers/${offer.id}/accept`,
            {
              method: "POST",
              headers: auth(rider.token),
            },
          );

          accepted += 1;

          await request(`/api/orders/${order.id}/status`, {
            method: "POST",
            headers: {
              ...auth(rider.token),
              "content-type": "application/json",
            },
            body: JSON.stringify({ status: "PICKED_UP" }),
          });

          await request(`/api/orders/${order.id}/status`, {
            method: "POST",
            headers: {
              ...auth(rider.token),
              "content-type": "application/json",
            },
            body: JSON.stringify({ status: "DELIVERED" }),
          });

          order.completed = true;
          completed += 1;

          if (completed % 10 === 0 || completed === ordersCount) {
            console.log(`Delivered ${completed}/${ordersCount}.`);
          }
        } catch (error) {
          if (![409, 410].includes(error.status)) {
            throw error;
          }
        }
      }
    });

    if (completed < ordersCount) await sleep(1_000);
  }

  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  const remaining = ordersCount - completed;

  console.log("\n--- SIMULATION SUMMARY ---");
  console.log(`Orders created: ${orders.length}`);
  console.log(`Offers accepted: ${accepted}`);
  console.log(`Orders delivered: ${completed}`);
  console.log(`Orders not completed: ${remaining}`);
  console.log(`Elapsed: ${elapsedSeconds.toFixed(1)} seconds`);
  console.log(`Throughput: ${(completed / Math.max(elapsedSeconds, 0.1)).toFixed(2)} deliveries/sec`);

  if (remaining > 0) {
    console.error(
      "Some orders were not delivered before the timeout. Inspect worker logs, rider offers and /ready before increasing the workload.",
    );
    process.exitCode = 1;
  }
} finally {
  clearInterval(locationTimer);
}
