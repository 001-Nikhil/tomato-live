
import { pool } from "../common/database.js";
import { checkRedisConnection, redis } from "../common/redis.js";
import { env } from "../common/env.js";

type DelayReason =
  | "rider_far"
  | "restaurant_slow"
  | "no_rider_available"
  | "payment_pending"
  | "rider_idle_offline"
  | "other";

interface OrderRecord {
  id: string;
  status: string;
  payment_status: string;
  total: string | number;
  created_at: Date;
  dest_lat: string | number;
  dest_lng: string | number;
  rider_id: string | null;
  restaurant_name: string;
  restaurant_lat: string | number;
  restaurant_lng: string | number;
  rider_online: boolean | null;
  last_seen_at: Date | null;
  has_pending_offer: boolean;
}

interface OrderEvent {
  type: string;
  from_status: string | null;
  to_status: string | null;
  meta: Record<string, unknown>;
  at: Date;
}

interface RiderEta {
  available: boolean;
  distance_km?: number;
  eta_minutes?: number;
  destination?: "restaurant" | "customer";
  message?: string;
}

const haversineKm = (
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number => {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = radians(lat2 - lat1);
  const dLng = radians(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(lat1)) *
      Math.cos(radians(lat2)) *
      Math.sin(dLng / 2) ** 2;

  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const getOrder = async (
  customerId: string,
  orderId?: string,
): Promise<OrderRecord | null> => {
  const result = await pool.query<OrderRecord>(
    `SELECT
       o.id,
       o.status,
       o.payment_status,
       o.total,
       o.created_at,
       o.dest_lat,
       o.dest_lng,
       o.rider_id,
       r.name AS restaurant_name,
       r.latitude AS restaurant_lat,
       r.longitude AS restaurant_lng,
       rd.online AS rider_online,
       rd.last_seen_at,
       EXISTS (
         SELECT 1
         FROM offers f
         WHERE f.order_id = o.id
           AND f.status = 'PENDING'
           AND f.expires_at > NOW()
       ) AS has_pending_offer
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     LEFT JOIN riders rd ON rd.id = o.rider_id
     WHERE o.customer_id = $1
       AND ($2::uuid IS NULL OR o.id = $2)
     ORDER BY o.created_at DESC
     LIMIT 1`,
    [customerId, orderId ?? null],
  );

  return result.rows[0] ?? null;
};

export const getRiderEta = async (
  order: OrderRecord,
): Promise<RiderEta> => {
  if (!order.rider_id) {
    return {
      available: false,
      message: "No rider has been assigned yet.",
    };
  }

  try {
    await checkRedisConnection();

    const positions = await redis.geopos(
      "riders:locations",
      order.rider_id,
    );

    const position = positions[0];

    if (!position || !position[0] || !position[1]) {
      return {
        available: false,
        message: "The rider's latest location is unavailable.",
      };
    }

    // Redis GEO returns longitude first, latitude second.
    const riderLng = Number(position[0]);
    const riderLat = Number(position[1]);

    const pickedUp = [
      "PICKED_UP",
      "DELIVERED",
    ].includes(order.status);

    const targetLat = pickedUp
      ? Number(order.dest_lat)
      : Number(order.restaurant_lat);

    const targetLng = pickedUp
      ? Number(order.dest_lng)
      : Number(order.restaurant_lng);

    const distance = haversineKm(
      riderLat,
      riderLng,
      targetLat,
      targetLng,
    );

    // Approximate urban speed. Before pickup, include a
    // five-minute preparation/collection buffer.
    const travelMinutes = (distance / 20) * 60;
    const eta = Math.ceil(
      travelMinutes + (pickedUp ? 0 : 5),
    );

    return {
      available: true,
      distance_km: Number(distance.toFixed(2)),
      eta_minutes: eta,
      destination: pickedUp ? "customer" : "restaurant",
    };
  } catch {
    return {
      available: false,
      message: "Live rider location is temporarily unavailable.",
    };
  }
};

export const getOrderEvents = async (
  customerId: string,
  orderId: string,
): Promise<OrderEvent[]> => {
  const result = await pool.query<OrderEvent>(
    `SELECT
       e.type,
       e.from_status,
       e.to_status,
       e.meta,
       e.at
     FROM order_events e
     JOIN orders o ON o.id = e.order_id
     WHERE o.id = $1
       AND o.customer_id = $2
     ORDER BY e.at ASC`,
    [orderId, customerId],
  );

  return result.rows;
};

const classifyDelay = (
  order: OrderRecord,
  eta: RiderEta,
): DelayReason => {
  if (
    order.payment_status === "PENDING" &&
    order.status !== "CANCELLED"
  ) {
    return "payment_pending";
  }

  if (
    order.status === "READY" &&
    !order.rider_id &&
    !order.has_pending_offer
  ) {
    return "no_rider_available";
  }

  if (
    order.rider_id &&
    (
      !order.rider_online ||
      !order.last_seen_at ||
      Date.now() - new Date(order.last_seen_at).getTime() >
        60_000
    )
  ) {
    return "rider_idle_offline";
  }

  if (
    eta.available &&
    eta.distance_km !== undefined &&
    eta.distance_km > 3
  ) {
    return "rider_far";
  }

  const ageMinutes =
    (Date.now() - new Date(order.created_at).getTime()) / 60_000;

  if (
    ["ACCEPTED", "PLACED"].includes(order.status) &&
    ageMinutes > 20
  ) {
    return "restaurant_slow";
  }

  return "other";
};

export const updateDelayReason = async (
  orderId: string,
  reason: DelayReason,
): Promise<void> => {
  await pool.query(
    `UPDATE orders
     SET delay_reason = $2
     WHERE id = $1
       AND delay_reason IS DISTINCT FROM $2`,
    [orderId, reason],
  );
};

const fallbackAnswer = (
  order: OrderRecord,
  eta: RiderEta,
  reason: DelayReason,
  question: string,
): string => {
  const q = question.toLowerCase();

  if (
    q.includes("late") ||
    q.includes("delay") ||
    q.includes("why")
  ) {
    const explanations: Record<DelayReason, string> = {
      payment_pending:
        "Payment confirmation is still pending, so the order cannot proceed normally.",
      no_rider_available:
        "Your food is ready, but a delivery rider has not been assigned yet.",
      rider_idle_offline:
        "The assigned rider's recent location update is unavailable. We are checking the delivery status.",
      rider_far:
        "Your assigned rider is currently some distance from the next destination.",
      restaurant_slow:
        "The restaurant appears to be taking longer than expected to prepare the order.",
      other:
        "I don't have enough information to identify a specific cause of delay.",
    };

    return explanations[reason];
  }

  if (
    q.includes("where") ||
    q.includes("track") ||
    q.includes("status")
  ) {
    if (eta.available) {
      return `Your order is ${order.status.toLowerCase().replaceAll("_", " ")}. The rider is approximately ${eta.distance_km} km from the ${eta.destination}. Estimated travel time is around ${eta.eta_minutes} minutes. This is an approximate estimate, not a guaranteed delivery time.`;
    }

    return `Your order is currently ${order.status.toLowerCase().replaceAll("_", " ")}. ${eta.message ?? "Live rider location is not available right now."}`;
  }

  return `Your order is currently ${order.status.toLowerCase().replaceAll("_", " ")}. Payment status: ${order.payment_status.toLowerCase()}.`;
};

interface ChatMessage {
  role: string;
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
}

const AI_TOOLS = [
  {
    type: "function",
    function: {
      name: "get_order",
      description: "Get the authenticated customer's order details.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_rider_eta",
      description: "Get approximate rider distance and ETA.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_order_events",
      description: "Get the order's recorded status and tracking events.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
  },
];

const askAi = async (
  question: string,
  order: OrderRecord,
  eta: RiderEta,
  events: OrderEvent[],
): Promise<string | null> => {
  if (!env.AI_API_KEY) return null;

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are Tomato Live's customer support assistant. Answer only using results returned by the available tools. You must call tools before answering questions about order status, location, ETA, or delays. Never invent an order status, location, event, or ETA. If information is unavailable, say so clearly. Keep answers concise and helpful.",
    },
    {
      role: "user",
      content: `Order ID: ${order.id}\nCustomer question: ${question}`,
    },
  ];

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(
      `${env.AI_BASE_URL.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.AI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: env.AI_MODEL,
          messages,
          tools: AI_TOOLS,
          tool_choice: "auto",
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (!response.ok) {
      throw new Error(`AI provider returned HTTP ${response.status}`);
    }

    const data = await response.json() as {
      choices?: Array<{
        message?: ChatMessage;
      }>;
    };

    const message = data.choices?.[0]?.message;

    if (!message) {
      throw new Error("AI provider returned an empty response");
    }

    if (!message.tool_calls?.length) {
      return message.content?.trim() || null;
    }

    messages.push({
    role: "assistant",
    ...(message.content !== undefined
        ? { content: message.content }
        : {}),
    tool_calls: message.tool_calls,
    });

    for (const call of message.tool_calls) {
      let result: unknown;

      switch (call.function.name) {
        case "get_order":
          result = {
            id: order.id,
            status: order.status,
            payment_status: order.payment_status,
            total: order.total,
            restaurant: order.restaurant_name,
          };
          break;

        case "get_rider_eta":
          result = eta;
          break;

        case "get_order_events":
          result = events;
          break;

        default:
          result = { error: "Unknown tool" };
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result),
      });
    }
  }

  return null;
};

export interface SupportAnswer {
  order_id: string;
  answer: string;
  status: string;
  payment_status: string;
  delay_reason: DelayReason;
  eta: RiderEta;
  source: "ai" | "fallback";
}

export const answerSupportQuestion = async (
  customerId: string,
  orderId: string | undefined,
  question: string,
): Promise<SupportAnswer | null> => {
  const order = await getOrder(customerId, orderId);

  if (!order) return null;

  const [eta, events] = await Promise.all([
    getRiderEta(order),
    getOrderEvents(customerId, order.id),
  ]);

  const delayReason = classifyDelay(order, eta);

  await updateDelayReason(order.id, delayReason);

  let aiAnswer: string | null = null;

  try {
    aiAnswer = await askAi(question, order, eta, events);
  } catch {
    // A provider outage must not make customer support unavailable.
    aiAnswer = null;
  }

  return {
    order_id: order.id,
    answer:
      aiAnswer ??
      fallbackAnswer(order, eta, delayReason, question),
    status: order.status,
    payment_status: order.payment_status,
    delay_reason: delayReason,
    eta,
    source: aiAnswer ? "ai" : "fallback",
  };
};

// Best-effort refresh after an operational event. A classification
// failure must never break the order or rider operation.
export const refreshOrderDelayReason = async (
  orderId: string,
): Promise<void> => {
  try {
    const result = await pool.query<OrderRecord>(
      `SELECT
         o.id,
         o.status,
         o.payment_status,
         o.total,
         o.created_at,
         o.dest_lat,
         o.dest_lng,
         o.rider_id,
         r.name AS restaurant_name,
         r.latitude AS restaurant_lat,
         r.longitude AS restaurant_lng,
         rd.online AS rider_online,
         rd.last_seen_at,
         EXISTS (
           SELECT 1
           FROM offers f
           WHERE f.order_id = o.id
             AND f.status = 'PENDING'
             AND f.expires_at > NOW()
         ) AS has_pending_offer
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       LEFT JOIN riders rd ON rd.id = o.rider_id
       WHERE o.id = $1`,
      [orderId],
    );

    const order = result.rows[0];
    if (!order) return;

    const eta = await getRiderEta(order);
    const reason = classifyDelay(order, eta);
    await updateDelayReason(order.id, reason);
  } catch (error) {
    console.error(
      `Failed to refresh delay reason for order \${orderId}:`,
      error,
    );
  }
};

export const refreshRiderDelayReasons = async (
  riderId: string,
): Promise<void> => {
  try {
    const result = await pool.query<{ id: string }>(
      `SELECT id
       FROM orders
       WHERE rider_id = $1
         AND status NOT IN ('DELIVERED', 'CANCELLED')
       ORDER BY created_at`,
      [riderId],
    );

    await Promise.all(
      result.rows.map((order) => refreshOrderDelayReason(order.id)),
    );
  } catch (error) {
    console.error(
      `Failed to refresh delay reasons for rider \${riderId}:`,
      error,
    );
  }
};

interface TrackingOrderRecord extends OrderRecord {
  updated_at: Date;
}

export const getOrderTrackingData = async (orderId: string) => {
  const result = await pool.query<TrackingOrderRecord>(
    `
      SELECT
        o.id,
        o.status,
        o.payment_status,
        o.total,
        o.created_at,
        o.updated_at,
        o.dest_lat,
        o.dest_lng,
        o.rider_id,
        r.name AS restaurant_name,
        r.latitude AS restaurant_lat,
        r.longitude AS restaurant_lng,
        rd.online AS rider_online,
        rd.last_seen_at,
        EXISTS (
          SELECT 1
          FROM offers f
          WHERE f.order_id = o.id
            AND f.status = 'PENDING'
            AND f.expires_at > NOW()
        ) AS has_pending_offer
      FROM orders o
      JOIN restaurants r ON r.id = o.restaurant_id
      LEFT JOIN riders rd ON rd.id = o.rider_id
      WHERE o.id = $1
      LIMIT 1
    `,
    [orderId],
  );

  const order = result.rows[0];

  if (!order) return null;

  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: Number(order.total),
    updated_at: order.updated_at,
    eta: await getRiderEta(order),
  };
};