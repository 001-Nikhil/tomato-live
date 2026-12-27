# Tomato Live â€” System Architecture

## 1. Overview

Tomato Live is a backend system for a real-time food delivery workflow. It supports customer order creation, restaurant order management, payment verification, asynchronous rider dispatch, capacity-safe offer acceptance, live delivery tracking, and AI-assisted customer support.

The application uses a modular monolithic API with a separate background worker. Both processes share the same PostgreSQL database and Redis infrastructure.

### Design principles

- PostgreSQL is the source of truth for persistent business state.
- Redis is used for fast geospatial and realtime operations, not as the durable order store.
- Background dispatch is asynchronous and decoupled from HTTP request handling.
- Critical state transitions are protected by database transactions and concurrency controls.
- APIs enforce authentication, role-based authorization, validation, and idempotency where required.
- External payment events are authenticated and protected against replay.

## 2. High-Level Architecture

```mermaid
flowchart TD
    C[Customer]
    R[Restaurant]
    D[Rider]

    API[Fastify API]

    PG[(PostgreSQL)]
    Redis[(Redis)]

    Outbox[Dispatch Outbox]
    Publisher[Outbox Publisher]
    Queue[BullMQ Queue]
    Worker[Dispatch Worker]

    Payment[Payment Webhook]
    SSE[SSE Tracking]
    Support[AI Support Service]
    LLM[External AI Provider]

    C --> API
    R --> API
    D --> API

    API --> PG
    API --> Redis

    API --> Outbox
    Outbox --> Publisher
    Publisher --> Queue
    Queue --> Worker

    Worker --> PG
    Worker --> Redis

    API --> Payment
    Payment --> PG

    API --> SSE
    SSE --> Redis
    SSE --> PG

    API --> Support
    Support --> PG
    Support --> Redis
    Support -. Optional .-> LLM
```

### Main components

| Component | Responsibility |
|---|---|
| Fastify API | HTTP endpoints, validation, authentication, authorization and business operations |
| PostgreSQL | Users, orders, payment state, dispatch records, reservations and durable application state |
| Redis | Rider geolocation, realtime event distribution and queue infrastructure |
| BullMQ | Asynchronous dispatch job delivery |
| Dispatch worker | Processes dispatch jobs and creates rider offers |
| SSE tracking | Streams order and rider updates to authorized clients |
| AI support | Answers order-related questions using retrieved application data |

The API and worker run as separate processes. Both must be available for asynchronous rider dispatch to operate.

## 3. Order Creation and Lifecycle

The customer creates an order through `POST /api/orders`.

The API validates the request, authenticates the customer, calculates the order total and persists the order transactionally.

Idempotency protection prevents repeated submissions with the same idempotency key from creating duplicate orders.

The primary order lifecycle is:

```mermaid
stateDiagram-v2
    [*] --> PLACED
    PLACED --> ACCEPTED: Payment confirmed
    ACCEPTED --> READY: Restaurant prepares order
    READY --> PICKED_UP: Rider picks up
    PICKED_UP --> DELIVERED: Delivery completed

    PLACED --> CANCELLED
    ACCEPTED --> CANCELLED
    READY --> CANCELLED
```

A restaurant cannot accept an order while its payment is pending. Payment confirmation is handled separately through the signed webhook contract.

Order status changes are validated against the permitted lifecycle.

## 4. Payment Verification

The payment integration uses a signed webhook endpoint:

`POST /api/payments/webhook`

The implementation verifies:

1. The timestamp and HMAC signature.
2. The webhook timestamp freshness window.
3. The event identifier and payload.
4. The order identifier and payment amount.
5. Whether the event has already been processed.

The signature is calculated over the timestamp and exact raw request body.

The timestamped signature format is:

```text
X-Signature: t=<unix_timestamp>,v1=<hex_hmac_sha256>
```

The accepted timestamp tolerance is 300 seconds.

Webhook processing uses a database transaction to ensure that payment state and event idempotency records remain consistent.

Duplicate events with the same identifier and payload are handled idempotently. Reusing an event identifier with a different payload is rejected.

## 5. Asynchronous Rider Dispatch

Rider dispatch is intentionally separated from the HTTP request lifecycle.

When a restaurant marks an order as `READY`:

1. The API updates the order and records a dispatch outbox entry transactionally.
2. The outbox publisher forwards eligible dispatch work to BullMQ.
3. The dispatch worker consumes the job.
4. Redis geospatial data is used to identify nearby riders.
5. Eligible riders are evaluated using availability and capacity.
6. A rider capacity reservation and time-limited offer are created.
7. The rider retrieves and accepts the offer through the API.

### Why use an outbox?

The outbox prevents a critical consistency problem: an order could become ready in PostgreSQL while the corresponding dispatch job fails to reach the queue.

Recording the outbox entry in the same transaction as the order update ensures that dispatch work remains recoverable independently of queue publication.

### Concurrency safety

The dispatch implementation protects against:

- Two riders accepting the same order.
- Multiple orders exceeding a rider's capacity.
- Duplicate dispatch jobs creating duplicate offers.
- Expired offers retaining capacity reservations.
- Competing transactions modifying the same rider or order.

PostgreSQL transactions and row-level locking protect critical acceptance and reservation operations.

An accepted offer transitions reserved capacity into active delivery capacity. Completion or cancellation releases the relevant capacity.

## 6. Data Model and Persistence

PostgreSQL is the authoritative store for durable application and business state.

The database schema is defined through SQL migrations. The following tables represent the actual implemented schema.

| Table | Purpose |
|---|---|
| `users` | User accounts, password hashes, roles and account status |
| `restaurants` | Restaurant profiles, ownership and geographic coordinates |
| `riders` | Rider accounts, capacity, active load, reserved load and online presence |
| `orders` | Customer orders, restaurant/rider references, lifecycle, payment state, totals, JSONB items and destination |
| `order_events` | Historical order lifecycle transitions and associated metadata |
| `idempotency_keys` | Associates customer request keys and request hashes with created orders |
| `offers` | Time-limited rider offers and their acceptance/expiry state |
| `dispatch_outbox` | Durable dispatch work awaiting publication to BullMQ |
| `dispatch_attempts` | Records rider attempts for individual orders |
| `payment_webhook_events` | Stores payment event identifiers, payload hashes and processing metadata |

### Important relationships

- A user can own a restaurant or rider profile through the corresponding user reference.
- An order references its customer, restaurant and optionally its assigned rider.
- An order contains its item details in the `items` JSONB array rather than a separate order-items table.
- An order can have multiple lifecycle events, offers and dispatch attempts.
- The dispatch outbox stores dispatch intent associated with an order.
- Payment webhook events reference the affected order.

### Rider capacity model

Rider capacity is represented directly in the `riders` table:

- `capacity`: maximum allowed delivery load.
- `active_load`: currently active deliveries.
- `reserved_load`: capacity temporarily reserved for pending offers.

The database enforces non-negative load and ensures that active plus reserved load does not exceed capacity.

This allows the dispatch implementation to reserve capacity without introducing a separate capacity-reservations table.

### Consistency boundaries

- Order creation and idempotency records are coordinated transactionally.
- Order readiness and dispatch outbox creation are coordinated to preserve dispatch intent.
- Payment event processing and payment state updates use database transactions.
- Offer acceptance and rider capacity changes are protected against concurrent writes.
- Unique constraints prevent duplicate customer idempotency keys, duplicate order/rider dispatch attempts and multiple pending offers for the same order.

Redis does not replace these durable database records.
## 7. Redis Responsibilities

Redis supports operations that benefit from low-latency access.

### Rider geolocation

Rider coordinates are stored in a Redis GEO index so the dispatch worker can search for nearby riders efficiently.

This avoids repeatedly scanning the PostgreSQL database for geospatial proximity during dispatch.

### Realtime order tracking

Redis Pub/Sub distributes relevant order and rider updates to tracking connections.

The API uses these updates to notify connected clients about status and location changes.

Pub/Sub is best-effort delivery, not durable event storage. Clients should retrieve the latest order state after reconnecting.

### Job queue

BullMQ uses Redis as its queue infrastructure. PostgreSQL remains authoritative for business records and dispatch-related persistence.

## 8. Live Order Tracking

The tracking endpoint is:

`GET /api/orders/:id/track`

It provides an authenticated Server-Sent Events (SSE) connection.

The server sends an initial snapshot containing the current order state and available rider information. Subsequent updates can include:

- Order status changes.
- Rider location updates.
- Estimated delivery time updates.

The server sends keepalive comments during inactivity and closes the stream after terminal order states.

Access is restricted to authorized parties associated with the order.

Because Redis Pub/Sub is not a durable event log, clients should reconnect and fetch the latest order state if they lose their stream connection.

## 9. AI-Assisted Customer Support

The support endpoint is:

`POST /api/support/ask`

The support service retrieves application data before answering order-related questions.

The implemented data-retrieval capabilities include:

- `get_order`: retrieves order information.
- `get_rider_eta`: retrieves rider ETA information.

Rider ETA is estimated using the rider's latest Redis GEO location and a Haversine distance calculation. The implementation assumes an approximate urban travel speed of 20 km/h and adds a five-minute collection buffer before pickup. This is a distance-based estimate, not a live traffic-aware routing prediction.
- `get_order_events`: retrieves order event history.

The AI provider is optional. If the provider is unavailable or no API key is configured, the service uses its deterministic fallback.

The fallback ensures that basic support functionality does not depend entirely on external model availability.

AI-generated responses are grounded in retrieved application data rather than treating the model as the source of truth.

## 10. Security and Reliability

The application incorporates the following protections:

- JWT authentication.
- Role-based access control.
- Request validation using Zod.
- Ownership checks for protected resources.
- Idempotent order creation.
- Timestamped HMAC webhook verification.
- Replay protection and payment amount validation.
- Transactional database updates.
- Concurrency-safe rider offer acceptance.
- Rider capacity reservation and release.
- Separate API and worker processes.

Production secrets are supplied through environment variables. They must never be committed to the repository.

## 11. Technology Choices and Trade-offs

| Decision | Reason | Trade-off |
|---|---|---|
| PostgreSQL for business state | Transactions, constraints and row-level locking | Requires careful transaction and lock management |
| Redis for rider locations | Fast geospatial lookup | Location data is separate from durable order state |
| BullMQ for dispatch | Background processing and retry support | Requires Redis and a separately running worker |
| Transactional outbox | Prevents lost dispatch intent between database and queue | Requires an outbox publisher and recovery handling |
| SSE for tracking | Simple server-to-client streaming over HTTP | Primarily one-way communication; reconnect handling is required |
| Separate worker process | Keeps dispatch processing outside HTTP request handling | Adds deployment and operational complexity |
| Optional AI provider | Enables richer support without making it a hard dependency | External provider failures require fallback behavior |

## 12. Testing and Verification

The project includes integration and dispatch concurrency tests.

The verified local checks include:

- TypeScript type checking.
- Production build.
- Integration test suite.
- Dispatch concurrency test suite.
- Dependency vulnerability audit.
- Production API health and readiness checks.
- Production order lifecycle smoke test.

The dispatch tests cover simultaneous offer acceptance, rider capacity competition, expired offers and duplicate dispatch protection.

The larger 100-rider / 300-order workload has not been independently verified as part of this submission and should not be interpreted as a measured production benchmark.

## 13. Deployment Topology

The deployed system uses separate services for:

- Fastify API.
- Background dispatch worker.
- PostgreSQL.
- Redis.

The API exposes health, readiness and Swagger documentation endpoints.

The worker must use the same relevant database and queue configuration as the API.

Database migrations must be applied before the application relies on the updated schema.

Production backup and monitoring configuration should be managed independently of application deployment.

---

**Repository:** https://github.com/001-Nikhil/tomato-live

**API documentation:** https://tomato-live-production-8f831e9d.up.railway.app/docs