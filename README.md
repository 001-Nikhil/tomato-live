# Tomato Live

A real-time food delivery backend built with Node.js, TypeScript,
Fastify, PostgreSQL, Redis and BullMQ.

Tomato Live demonstrates transactional order management, idempotent
APIs, asynchronous rider dispatch, concurrency-safe capacity
reservations, live order tracking, payment webhook verification and
AI-assisted customer support.

## Table of Contents

-   [Features](#features)
-   [Architecture](#architecture)
-   [Technology Stack](#technology-stack)
-   [Getting Started](#getting-started)
-   [API Reference](#api-reference)
-   [Order Lifecycle](#order-lifecycle)
-   [Rider Dispatch](#rider-dispatch)
-   [Payment Webhook](#payment-webhook)
-   [Live Order Tracking](#live-order-tracking)
-   [AI-Assisted Support](#ai-assisted-support)
-   [Testing](#testing)
-   [Load Simulation](#load-simulation)
-   [Deployment Checklist](#deployment-checklist)
-   [License](#license)

## Features

-   Idempotent order creation
-   Role-based access control with JWT authentication
-   Transactional dispatch outbox with duplicate dispatch protection
-   Rider capacity reservations with offer expiry and release
-   Atomic offer acceptance
-   Live order tracking over Server-Sent Events (SSE)
-   HMAC-verified payment webhooks with replay protection
-   AI-assisted customer support with a deterministic fallback

## Architecture

``` mermaid
flowchart TD
    Client[Customer / Restaurant / Rider] --> API[Fastify API]
    API --> PG[(PostgreSQL)]
    API --> Redis[(Redis)]
    API --> Outbox[Dispatch Outbox]
    Outbox --> Publisher[Outbox Publisher]
    Publisher --> Queue[BullMQ]
    Queue --> Worker[Dispatch Worker]
    Worker --> PG
    Worker --> Redis
    Worker --> Offers[Rider Offers]
    API --> SSE[Order Tracking SSE]
    SSE --> Redis
    API --> Support[AI Support]
    Support --> PG
    Support --> Redis
```

PostgreSQL is the source of truth for orders, offers and rider capacity.
Redis GEO stores recent rider locations.

## Technology Stack

  Area                    Technology
  ----------------------- ---------------------
  Runtime and language    Node.js, TypeScript
  Web framework           Fastify
  Database                PostgreSQL
  Cache and geolocation   Redis
  Job queue               BullMQ
  Validation              Zod
  API documentation       Fastify Swagger
  Local infrastructure    Docker Compose

## Getting Started

### Prerequisites

-   Node.js 22 or later
-   npm
-   Docker with Docker Compose

### 1. Install dependencies

``` bash
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env`.

For PowerShell:

``` powershell
Copy-Item .env.example .env
```

For macOS/Linux:

``` bash
cp .env.example .env
```

Review the values in `.env`. Set strong, unique values for `JWT_SECRET`
(at least 32 characters) and `WEBHOOK_SECRET` (at least 16 characters).
The example values are for local development only.

`AI_API_KEY` is optional. Without it, the support endpoint uses its
deterministic fallback.

`EVAL_ENABLED=true` enables the evaluation actor endpoint for local
testing and load simulation. Keep it disabled in production unless an
evaluation environment explicitly requires it.

### 3. Start infrastructure

``` bash
docker compose up -d
```

### 4. Run database migrations

``` bash
npm run migrate:up
```

### 5. Start the API and the dispatch worker

The API and worker are separate processes. Both must be running for
asynchronous dispatch.

Terminal 1:

``` bash
npm run dev
```

Terminal 2:

``` bash
npm run worker
```

The API runs at `http://localhost:3001`, with Swagger UI at
`http://localhost:3001/docs`.

## API Reference

Authenticated endpoints use bearer JWT authentication with role-based
access control.

### System

  Method   Endpoint    Purpose
  -------- ----------- -----------------------
  GET      `/health`   Service health
  GET      `/ready`    Dependency readiness
  GET      `/docs`     Swagger documentation

### Authentication

  Method   Endpoint               Purpose
  -------- ---------------------- ----------------------
  POST     `/api/auth/register`   Register a user
  POST     `/api/auth/login`      Authenticate a user
  GET      `/api/auth/me`         Get the current user

### Orders

  Method   Endpoint                   Purpose
  -------- -------------------------- ------------------------------
  POST     `/api/orders`              Create an order
  GET      `/api/orders/:id`          Retrieve an authorized order
  POST     `/api/orders/:id/status`   Update order status
  GET      `/api/orders/:id/track`    Track an order live

### Riders

  Method   Endpoint                                   Purpose
  -------- ------------------------------------------ -----------------------
  POST     `/api/riders/:id/location`                 Update rider location
  GET      `/api/riders/:id/offers`                   List rider offers
  POST     `/api/riders/:id/offers/:offerId/accept`   Accept an offer

### Payments, Support and Evaluation

  -------------------------------------------------------------------------
  Method                  Endpoint                  Purpose
  ----------------------- ------------------------- -----------------------
  POST                    `/api/payments/webhook`   Receive payment events

  POST                    `/api/support/ask`        Ask AI-assisted support

  POST                    `/api/eval/actors`        Provision evaluation
                                                    actors; requires
                                                    `EVAL_ENABLED=true`
  -------------------------------------------------------------------------

## Order Lifecycle

``` text
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
```

Orders may be cancelled where the lifecycle permits. A restaurant can
accept an order only after successful payment.

## Rider Dispatch

1.  A restaurant marks an order `READY`.
2.  The API records a dispatch outbox entry in the same transaction.
3.  The outbox publisher sends the job to BullMQ.
4.  The dispatch worker searches for nearby eligible riders, based on
    location, availability and remaining capacity.
5.  The dispatch engine reserves rider capacity and creates a
    time-limited offer.
6.  The rider accepts the offer through an atomic transaction.
7.  Reserved capacity becomes active capacity.
8.  Delivery releases the active capacity.

### Concurrency handling

Offer acceptance uses database transactions and row-level locking to
prevent multiple riders from accepting the same order. The system also
handles:

-   Expired offers and release of their reservations
-   Duplicate dispatch jobs
-   Competing orders for limited rider capacity
-   Capacity transfer from reserved to active delivery

## Payment Webhook

`POST /api/payments/webhook` accepts payment success and failure events.

Required headers:

``` http
x-webhook-id: unique-event-id
x-webhook-signature: sha256=<HMAC-SHA256>
```

The signature is calculated over the exact raw request body using
`WEBHOOK_SECRET`.

Replaying an event with the same ID and payload is idempotent. Reusing
an event ID with a different payload is rejected.

## Live Order Tracking

`GET /api/orders/:id/track` provides an authenticated SSE stream with
these events:

-   `snapshot`
-   `status`
-   `rider_location`
-   `eta`

ETA is calculated from rider location, destination coordinates,
estimated travel speed and, before pickup, a preparation buffer.

Redis Pub/Sub notifications are best-effort, so clients should retrieve
the order again after reconnecting.

## AI-Assisted Support

`POST /api/support/ask` answers order questions using tools that
retrieve:

-   Order information
-   Rider ETA
-   Order event history

Responses are grounded in the retrieved order data. When no AI API key
is available, a deterministic fallback provides basic support responses.

Delays are classified as one of:

-   `rider_far`
-   `restaurant_slow`
-   `no_rider_available`
-   `payment_pending`
-   `rider_idle_offline`
-   `other`

## Testing

  Command                   Purpose
  ------------------------- ----------------------------
  `npm run typecheck`       TypeScript type checking
  `npm run build`           Build the project
  `npm test`                Integration tests
  `npm run test:dispatch`   Dispatch concurrency tests

Integration tests use a separate test database and Redis configuration.

> **Warning:** Never point test environment variables at a database
> containing important development or production data.

## Load Simulation

`scripts/simulate-load.mjs` exercises the full HTTP workflow: actor
creation, order creation, signed payment events, restaurant status
updates, rider offers, offer acceptance and delivery.

The API and worker must be running, `WEBHOOK_SECRET` must be set in
`.env`, and `EVAL_ENABLED=true` must be set in the API environment.
Restart the API after changing this setting so the process loads the
updated environment.

> **Warning:** Evaluation actors, orders and payment events persist in
> the database and are not deleted automatically. Use a dedicated
> development or evaluation environment, and start with a small
> workload.

``` bash
# Default local run
npm run simulate:load

# Custom workload
node scripts/simulate-load.mjs --riders=10 --orders=30 --timeout=180

# Larger evaluation workload
node scripts/simulate-load.mjs --riders=100 --orders=300 --timeout=240

# Remote target (requires explicit opt-in)
node scripts/simulate-load.mjs --url=https://your-api.example.com --riders=10 --orders=30 --allow-remote=true
```

## Deployment Checklist

-   [ ] Configure production PostgreSQL and Redis
-   [ ] Set strong JWT and webhook secrets
-   [ ] Run database migrations before serving traffic
-   [ ] Run the API and dispatch worker as separate services
-   [ ] Set `EVAL_ENABLED=false` unless evaluation actor creation is
    explicitly required
-   [ ] Verify `/health`, `/ready` and `/docs`
-   [ ] Configure payment webhook signing
-   [ ] Configure database backups
-   [ ] Set up monitoring and application logs

## License

No license has been specified yet.
