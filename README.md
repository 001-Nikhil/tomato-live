# Tomato Live

A real-time food delivery backend built with Node.js, TypeScript, Fastify, PostgreSQL, Redis and BullMQ.

Tomato Live demonstrates transactional order management, idempotent APIs, asynchronous rider dispatch, concurrency-safe capacity reservations, live order tracking, payment webhook verification and AI-assisted customer support.

**Live API:** [Swagger UI](https://tomato-live-production-8f831e9d.up.railway.app/docs) Â· [Health Check](https://tomato-live-production-8f831e9d.up.railway.app/health) Â· [Readiness Check](https://tomato-live-production-8f831e9d.up.railway.app/ready)

## Table of Contents

- [Features](#features)
- [Architecture](#architecture)
- [Technology Stack](#technology-stack)
- [Getting Started](#getting-started)
- [API Reference](#api-reference)
- [Order Lifecycle](#order-lifecycle)
- [Rider Dispatch](#rider-dispatch)
- [Payment Webhook](#payment-webhook)
- [Live Order Tracking](#live-order-tracking)
- [AI-Assisted Support](#ai-assisted-support)
- [Testing](#testing)
- [Load Simulation](#load-simulation)
- [Live Deployment](#live-deployment)
- [Operational Checklist](#operational-checklist)
- [License](#license)

## Features

- Idempotent order creation
- JWT authentication and role-based access control
- Transactional dispatch outbox with duplicate dispatch protection
- Rider capacity reservations with offer expiry and release
- Atomic offer acceptance
- Live order tracking over Server-Sent Events (SSE)
- HMAC-verified payment webhooks with replay protection
- AI-assisted customer support with a deterministic fallback
- Redis GEO-based nearby rider discovery
- Asynchronous background processing through BullMQ

## Architecture

```mermaid
flowchart TD
    Client[Customer / Restaurant / Rider] --> API[Fastify API]

    API --> PG[(PostgreSQL)]
    API --> Redis[(Redis)]

    subgraph Persistence
        PG --> Orders[Orders and Dispatch Outbox]
    end

    Orders --> Publisher[Outbox Publisher]
    Publisher --> Queue[BullMQ]
    Queue --> Worker[Dispatch Worker]

    Worker --> PG
    Worker --> Redis
    Worker --> Offers[Rider Offers]

    API --> SSE[Order Tracking SSE]
    SSE --> Redis

    API --> Support[AI-Assisted Support]
    Support --> PG
    Support --> Redis
```

PostgreSQL is the source of truth for orders, dispatch offers, rider capacity and transactional state.

Redis GEO stores recent rider locations and supports nearby rider discovery. Redis Pub/Sub enables real-time tracking notifications, while BullMQ handles asynchronous dispatch jobs.

The transactional outbox ensures that dispatch events are persisted alongside the corresponding database transaction before being published to the background queue.

## Technology Stack

| Area | Technology |
|---|---|
| Runtime and language | Node.js, TypeScript |
| Web framework | Fastify |
| Database | PostgreSQL |
| Cache and geolocation | Redis |
| Job queue | BullMQ |
| Validation | Zod |
| API documentation | Fastify Swagger |
| Local infrastructure | Docker Compose |
| Deployment | Railway |

## Getting Started

### Prerequisites

- Node.js 22 or later
- npm
- Docker with Docker Compose

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment variables

Copy `.env.example` to `.env`.

**PowerShell:**

```powershell
Copy-Item .env.example .env
```

**macOS/Linux:**

```bash
cp .env.example .env
```

Review the values in `.env`.

Set strong, unique values for:

- `JWT_SECRET` — at least 32 characters.
- `WEBHOOK_SECRET` — at least 16 characters.

The example values are for local development only. Never commit actual secrets or production environment files.

`AI_API_KEY` is optional. Without it, the support endpoint uses its deterministic fallback.

`EVAL_ENABLED=true` enables the evaluation actor provisioning endpoint. Enable it for local testing or an evaluation environment when required. In production, keep it disabled unless explicitly needed. Restart the API after changing this setting.

### 3. Start infrastructure

```bash
docker compose up -d
```

### 4. Run database migrations

```bash
npm run migrate:up
```

### 5. Start the API and dispatch worker

The API and worker are separate processes. Both must be running for asynchronous dispatch.

**Terminal 1 — API:**

```bash
npm run dev
```

**Terminal 2 — Worker:**

```bash
npm run worker
```

The API runs at:

`http://localhost:3001`

Swagger UI:

`http://localhost:3001/docs`

## API Reference

Authenticated endpoints use bearer JWT authentication with role-based access control.

### System

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/health` | Service health |
| GET | `/ready` | Dependency readiness |
| GET | `/docs` | Swagger documentation |

### Authentication

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/auth/register` | Register a user |
| POST | `/api/auth/login` | Authenticate a user |
| GET | `/api/auth/me` | Get the current user |

### Orders

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/orders` | Create an order |
| GET | `/api/orders/:id` | Retrieve an authorized order |
| POST | `/api/orders/:id/status` | Update order status |
| GET | `/api/orders/:id/track` | Track an order live |

### Riders

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/riders/:id/location` | Update rider location |
| GET | `/api/riders/:id/offers` | List rider offers |
| POST | `/api/riders/:id/offers/:offerId/accept` | Accept an offer |

### Payments, Support and Evaluation

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/payments/webhook` | Receive payment events |
| POST | `/api/support/ask` | Ask AI-assisted support |
| POST | `/api/eval/actors` | Provision evaluation actors; requires `EVAL_ENABLED=true` |

For complete request schemas, response formats and authentication requirements, refer to the live [Swagger documentation](https://tomato-live-production-8f831e9d.up.railway.app/docs).

### Evaluation Actor Provisioning

`POST /api/eval/actors` creates test identities for automated evaluation. The endpoint is available only when `EVAL_ENABLED=true`; otherwise, it returns HTTP `404`.

Example request:

```json
{
  "riders": 10,
  "restaurants": 5,
  "customers": 10,
  "near": {
    "lat": 12.9716,
    "lng": 77.5946
  },
  "rider_capacity": 3
}
```

The coordinates above are an example location and can be replaced with the evaluation area.

Each requested actor is created with a role-specific access token. The response contains separate `customers`, `restaurants` and `riders` arrays. Each actor includes its profile ID, user ID and JWT; rider entries also include capacity.

- Actor counts must each be between 0 and 100.
- At least one actor must be requested.
- Rider capacity must be between 1 and 20.
- Generated JWTs expire after 24 hours.
- Actor creation is transactional: a failed request rolls back the actor records.
- Created evaluation records persist and are not automatically deleted.

Use the returned token as a Bearer token for requests requiring that actor's role. Do not publish or commit generated tokens.


## Order Lifecycle

```text
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
```

Orders may be cancelled where the lifecycle permits.

A restaurant can accept an order only after successful payment.

## Rider Dispatch

1. A restaurant marks an order as `READY`.
2. The API records a dispatch outbox entry in the same database transaction.
3. The outbox publisher sends the dispatch job to BullMQ.
4. The dispatch worker searches for nearby eligible riders based on location, availability and remaining capacity.
5. The dispatch engine reserves rider capacity and creates a time-limited offer.
6. The rider accepts the offer through an atomic transaction.
7. Reserved capacity becomes active capacity.
8. Delivery releases the active capacity.

### Concurrency Handling

Offer acceptance uses database transactions and row-level locking to prevent multiple riders from accepting the same order.

The system also handles:

- Expired offers and reservation release
- Duplicate dispatch jobs
- Competing orders for limited rider capacity
- Capacity transfer from reserved to active delivery
- Retrying eligible riders after expired or cancelled offers

## Payment Webhook

`POST /api/payments/webhook` accepts payment success and failure events.

### Signature Verification

The endpoint requires the `X-Signature` header:

```http
X-Signature: t=<unix_timestamp>,v1=<hex_hmac_sha256>
```

The HMAC-SHA256 signature is calculated using `WEBHOOK_SECRET` over:

```text
<unix_timestamp>.<exact_raw_request_body>
```

The timestamp must be within 300 seconds of the server time. Invalid signatures and expired timestamps are rejected.

### Request Body

```json
{
  "id": "unique-event-id",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order-uuid",
    "amount": 300
  }
}
```

The event ID is used for idempotency. The payment amount must match the order total.

### Replay Protection and Payment Safety

- Replaying an event with the same ID and payload is idempotent.
- Reusing an event ID with a different payload is rejected.
- Incorrect payment amounts are rejected.
- Expired or forged signatures are rejected.
- Payment state changes are performed transactionally.
- Restaurants cannot accept orders while payment is pending.

## Live Order Tracking

`GET /api/orders/:id/track` provides an authenticated Server-Sent Events (SSE) stream.

Supported events:

- `snapshot`
- `status`
- `rider_location`
- `eta`

ETA is calculated from rider location, destination coordinates, estimated travel speed and, before pickup, a preparation buffer.

Redis Pub/Sub notifications are best-effort. Clients should retrieve the order again after reconnecting to obtain the latest state.

## AI-Assisted Support

`POST /api/support/ask` answers authenticated customer questions using order data retrieved by the backend.

The optional AI integration uses an OpenAI-compatible Chat Completions API. Configure:

- `AI_API_KEY`: optional provider API key.
- `AI_MODEL`: model identifier; defaults to `gpt-4o-mini`.
- `AI_BASE_URL`: provider API base URL; defaults to `https://api.openai.com/v1`.

When configured, the assistant can call these backend tools:

- `get_order`: retrieves the authenticated customer's order details.
- `get_rider_eta`: provides the calculated rider ETA.
- `get_order_events`: retrieves the order's recorded tracking events.

The provider request has a 15-second timeout. If the API key is absent, the provider request fails, or no usable AI answer is returned, the service uses its deterministic fallback. A provider outage does not make the support endpoint unavailable.

The response identifies its answer source as `ai` or `fallback`.

**Verification note:** The application code implements the optional provider integration and fallback. A successful live external AI-provider request has not been independently verified as part of this deployment check. The deterministic fallback is available without an AI API key.

### Delay Classification

Order delays can be classified using the following reasons:

- `rider_far`
- `restaurant_slow`
- `no_rider_available`
- `payment_pending`
- `rider_idle_offline`
- `other`
## Feature Implementation Status

| Feature | Status | Notes |
|---|---|---|
| Authentication and role-based access | Implemented | JWT-based authentication and role checks |
| Order creation and lifecycle | Implemented | Transactional order operations and idempotency |
| Payment verification | Implemented | Signed webhook validation, timestamp checks and replay protection |
| Rider dispatch | Implemented | BullMQ, Redis, outbox processing, offers and retries |
| Rider capacity and concurrency | Implemented | Transactional reservations and atomic offer acceptance |
| Live order tracking | Implemented | Authenticated Server-Sent Events |
| AI-assisted support | Implemented | Order lookup, rider ETA and event-history tools |
| Deterministic support fallback | Implemented | Available when the external AI provider is unavailable |
| External AI provider execution | Not independently verified | Provider integration is implemented; a successful live provider request has not been verified |
| 100-rider / 300-order benchmark | Not run | The larger benchmark remains unverified |

## Test Access

The project does not ship with fixed demo usernames or passwords. Evaluation accounts can be provisioned dynamically through:

`POST /api/eval/actors`

Set `EVAL_ENABLED=true` in the API environment before using this endpoint.

Example request:

```json
{
  "customers": 1,
  "restaurants": 1,
  "riders": 1
}
```

The endpoint returns the created actors, their profile and user IDs, and JWT tokens. Rider entries also include their configured capacity. Use the returned token as a bearer token when calling authenticated endpoints:

`Authorization: Bearer <token>`

Evaluation tokens expire after 24 hours. Provisioned actors and related records persist in the database; use a dedicated evaluation environment. Do not publish generated tokens or credentials.

## AI Usage Log

### AI-assisted development

ChatGPT and Claude Code were used as development assistants for implementation guidance, debugging, code review support and documentation. The developer ran the project verification commands and reviewed the resulting implementation.

### AI functionality in the application

The support endpoint, `POST /api/support/ask`, contains an optional OpenAI-compatible Chat Completions integration. Its available tools are:

- `get_order`
- `get_rider_eta`
- `get_order_events`

The external provider is configurable through `AI_API_KEY`, `AI_MODEL` and `AI_BASE_URL`. When the provider is unavailable or no API key is configured, the application uses deterministic fallback responses.

The code integration and fallback behavior are implemented. A successful live request to the external AI provider has not been independently verified in the deployed environment.

## Testing

The project includes automated tests for application behavior, API functionality and dispatch concurrency.

| Command | Purpose |
|---|---|
| `npm run typecheck` | TypeScript type checking |
| `npm run build` | Build the project |
| `npm test` | Integration tests |
| `npm run test:dispatch` | Dispatch concurrency tests |

Integration tests use a separate test database and Redis configuration.

> **Warning:** Never point test environment variables at a database containing important development or production data.

## Load Simulation

`scripts/simulate-load.mjs` exercises the HTTP workflow, including:

- Evaluation actor creation
- Order creation
- Signed payment events
- Restaurant status updates
- Rider offer retrieval and acceptance
- Delivery completion

The API and worker must be running, `WEBHOOK_SECRET` must be configured, and `EVAL_ENABLED=true` must be set in the API environment.

Restart the API after changing the evaluation setting.

> **Warning:** Evaluation actors, orders and payment events persist in the database and are not deleted automatically. Use a dedicated development or evaluation environment. Do not run large simulations against production without considering their persistent data and operational impact.

### Running the Simulation

**Default local run:**

```bash
npm run simulate:load
```

**Custom workload:**

```bash
node scripts/simulate-load.mjs --riders=10 --orders=30 --timeout=180
```

**Larger evaluation workload:**

```bash
node scripts/simulate-load.mjs --riders=100 --orders=300 --timeout=240
```

**Remote target — requires explicit opt-in:**

```bash
node scripts/simulate-load.mjs --url=https://your-api.example.com --riders=10 --orders=30 --allow-remote=true
```

### Load Test Status

A local end-to-end simulation was successfully executed with 10 orders completing the delivery workflow.

The production deployment was separately verified through a complete order lifecycle, from order creation to successful delivery.

The full evaluation workload of 100 riders and 300 orders over two minutes has not yet been executed and verified.

## Live Deployment

Tomato Live is deployed on Railway.

| Resource | URL |
|---|---|
| API Base URL | [Open API](https://tomato-live-production-8f831e9d.up.railway.app) |
| Swagger UI | [Open Swagger](https://tomato-live-production-8f831e9d.up.railway.app/docs) |
| Health Check | [Check Health](https://tomato-live-production-8f831e9d.up.railway.app/health) |
| Readiness Check | [Check Readiness](https://tomato-live-production-8f831e9d.up.railway.app/ready) |

### Railway Services

The production deployment uses four services:

| Service | Responsibility |
|---|---|
| `tomato-live` | Fastify HTTP API |
| `tomato-live-worker` | Background dispatch worker |
| PostgreSQL | Persistent application data and transactional state |
| Redis | Rider geolocation, BullMQ queues and real-time coordination |

The API and worker run as separate services using the same application repository.

### Build and Start Configuration

| Setting | API | Worker |
|---|---|---|
| Build command | `npm run build` | `npm run build` |
| Start command | `npm run start` | `npm run worker` |
| Pre-deploy command | `npm run migrate:up` | Not required |
| Health check | `/health` | Not configured |

Railway provides the API port through its `PORT` environment variable.

### Environment Variables

Configure the following variables in Railway:

| Variable | Purpose |
|---|---|
| `NODE_ENV` | Set to `production` |
| `DATABASE_URL` | Railway PostgreSQL connection |
| `REDIS_URL` | Railway Redis connection |
| `JWT_SECRET` | Strong, unique JWT signing secret |
| `WEBHOOK_SECRET` | Strong, unique webhook verification secret |
| `EVAL_ENABLED` | Enabled for the current evaluation deployment |
| `AI_API_KEY` | Optional; deterministic support fallback is available without it |

The API and worker must use matching database, Redis and secret configuration.

Never commit production secrets or expose them in documentation, screenshots or logs.

### Deployment Verification

The production deployment was verified with:

- API health check returning HTTP `200`.
- Readiness check confirming PostgreSQL and Redis connectivity.
- Swagger documentation accessible with HTTP `200`.
- Successful production order creation.
- Complete production order lifecycle from `PLACED` to `DELIVERED`.
- Order detail endpoint returning correctly serialized item, restaurant, rider and delivery information.
- API and background worker deployed as separate Railway services.

## Operational Checklist

### Completed Deployment and Verification

- [x] Configure production PostgreSQL and Redis
- [x] Configure JWT and webhook signing secrets
- [x] Run database migrations
- [x] Deploy API and dispatch worker as separate Railway services
- [x] Verify `/health`, `/ready` and `/docs`
- [x] Verify production order creation and delivery lifecycle
- [x] Verify order detail response serialization
- [x] Run automated integration and dispatch concurrency tests
- [x] Push the final application changes to GitHub

### Future Production Hardening

- [ ] Configure automated database backups
- [ ] Set up production monitoring and alerting
- [ ] Execute and record the full 100-rider / 300-order evaluation load test
- [ ] Disable evaluation actor provisioning when no longer required

## License

No license has been specified yet.