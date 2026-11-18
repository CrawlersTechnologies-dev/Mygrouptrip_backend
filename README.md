# MyGroupTrip Backend — Node.js + TypeScript + Fastify + Prisma + Supabase PostgreSQL

> Production-ready rewrite of the original FastAPI + MongoDB backend.
> **100 % of endpoints, WebSocket events, payload shapes, cookies, JWTs,
> permissions and business logic are preserved.** The React / mobile frontend
> works without changing a single line.

---

## Table of contents

1. [Architecture](#architecture)
2. [Tech stack](#tech-stack)
3. [Folder structure](#folder-structure)
4. [Quick start (local)](#quick-start-local)
5. [Quick start (Docker)](#quick-start-docker)
6. [Configuration reference](#configuration-reference)
7. [Database & migrations](#database--migrations)
8. [API endpoints](#api-endpoints)
9. [WebSocket protocol](#websocket-protocol)
10. [Deployment notes](#deployment-notes)
11. [Testing](#testing)
12. [Troubleshooting](#troubleshooting)

---

## Architecture & Role Boundaries

> **Canonical Specification**: See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the exhaustive technical specification of the Travel Agency marketplace, seat inventory concurrency locking, and settlement lifecycles.
>
> 🌍 **Global-First Architecture Mandate (ADR-001)**:
> *"India is our initial launch market, but India is a configuration profile—not the system architecture."*
> See [ADR-001](../docs/architecture/ADR-001-GLOBAL-FIRST-ARCHITECTURE.md) for database minor unit formatting, currency isolation, and payment provider abstraction rules.

```
                    ┌─────────────────────────────────────────┐
                    │               MYGROUPTRIP               │
                    └────────────────────┬────────────────────┘
                                         │
              ┌──────────────────────────┴──────────────────────────┐
              ▼                                                     ▼
     ┌──────────────────┐                                ┌─────────────────────┐
     │     TRAVELER     │                                │     HOST PROFILE    │
     │  (users table)   │                                │(host_profiles table)│
     └──────────────────┘                                └──────────┬──────────┘
                                                                    │
                                       ┌────────────────────────────┴────────────────────────────┐
                                       ▼                                                         ▼
                        ┌──────────────────────────────┐                         ┌──────────────────────────────┐
                        │        TOUR OPERATOR         │                         │       EVENT ORGANIZER        │
                        │   [CURRENT ACTIVE RELEASE]   │                         │  [FUTURE SCOPE / RESERVED]   │
                        │ professional_type =          │                         │ professional_type = null     │
                        │ 'TOUR_OPERATOR'              │                         │ host_type = 'individual'     │
                        └──────────────┬───────────────┘                         └──────────────────────────────┘
                                       │
                                       ▼
                        ┌──────────────────────────────┐
                        │        AGENCY DOMAIN         │
                        │      (/api/agency/*)         │
                        └──────────────┬───────────────┘
                                       │
              ┌────────────────────────┼────────────────────────┐
              ▼                        ▼                        ▼
     ┌─────────────────┐      ┌─────────────────┐      ┌─────────────────┐
     │      TRIPS      │      │    BOOKINGS     │      │      CHAT       │
     │ (Departures)    │      │ (Holds / Orders)│      │  (Inquiries)    │
     └────────┬────────┘      └────────┬────────┘      └─────────────────┘
              │                        │
              ▼                        ▼
     ┌─────────────────┐      ┌─────────────────┐
     │     PAYMENT     │      │     REFUND      │
     │ (Razorpay Orders│      │(Automated Policy│
     │  & Transactions)│      │  & Releases)    │
     └────────┬────────┘      └────────┬────────┘
              │                        │
              └───────────┬────────────┘
                          ▼
              ┌─────────────────────────┐
              │       SETTLEMENT        │
              │(Gross - Comm - Refunds) │
              └───────────┬─────────────┘
                          ▼
              ┌─────────────────────────┐
              │         PAYOUT          │
              │ (BigInt Paise Ledger)   │
              └───────────┬─────────────┘
                          ▼
              ┌─────────────────────────┐
              │    BANK VERIFICATION    │
              │  (Penny Drop Validation)│
              └─────────────────────────┘
```

### Core Roles & Release Scopes
1. **Traveler (`User`)**: Books commercial group departures, places 10-minute concurrency holds, completes Razorpay payments, and cancels bookings with automated tiered refunds.
2. **Tour Operator (`HostProfile`, `professional_type: 'TOUR_OPERATOR'`)** *(Active Core Release)*: Onboards brand & legal KYC, manages up to 3 bank accounts with Penny Drop validation, creates commercial multi-day group departures, monitors bookings, and receives automated settlements and payouts.
3. **Platform Admin (`User`, `role: 'admin'`)**: Reviews and approves agency KYC submissions, moderates departures, configures platform commission percentages, and audits financial payouts.
4. **Event Host (`HostProfile`, `professional_type: null`)** *(Future Scope)*: Single-day local event creation and ticket bookings are reserved for future release.

Design highlights:

- **Clean architecture** — routes  validators (Zod)  services  Prisma repository layer.
- **Concurrency-safe seat inventory** — row-level locking with PostgreSQL `SELECT FOR UPDATE` prevents overselling during simultaneous traveler checkouts.
- **Integer monetary precision** — all payouts and financial transactions are stored in integer BigInt paise (`amount * 100`) to guarantee zero floating-point rounding errors.
- **Repository pattern** — every database access goes through a single Prisma
  client with typed models; no raw MongoDB or ORM leakage into routes.
- **Dependency injection at boundaries** — logger, DB, Redis, and R2 are
  singletons imported by services (easy to mock in tests, no framework magic).
- **SOLID** — small, focused modules; each service owns one collection of
  business rules; interfaces (`Res<T>` service return type) are consistent.
- **Graceful degradation** — Redis, Google Maps, Resend and R2 are all
  optional; the app boots and serves traffic even if none are configured.
- **Structured logging** — Pino for JSON logs in production, pretty logs in dev.
- **Compression** — Brotli + gzip on all responses ≥ 1 KB.
- **Prepared statements + connection pooling** — Prisma + Supabase pgbouncer.
- **Zero downtime cascades** — every child table has an explicit `onDelete: Cascade`
  so account deletion / trip deletion runs in a single transaction.

## Tech stack

| Layer            | Choice                                    |
| ---------------- | ----------------------------------------- |
| Runtime          | Node.js 20 (works on 22 too)              |
| HTTP framework   | [Fastify 5](https://fastify.dev)          |
| Validation       | [Zod](https://zod.dev)                    |
| ORM              | [Prisma 6](https://www.prisma.io)         |
| Database         | Supabase PostgreSQL (or any Postgres 14+) |
| WebSockets       | `@fastify/websocket`                      |
| Auth             | HS256 JWT (cookies + Bearer) + Google ID token |
| Password hashing | `bcryptjs`                                |
| Object storage   | Cloudflare R2 (`@aws-sdk/client-s3`)      |
| Image pipeline   | `sharp` (resize + WebP)                   |
| Email            | Resend                                    |
| Rate limiting    | Redis or in-memory sliding window         |
| Logging          | `pino` (+ `pino-pretty` in dev)           |
| API docs         | `@fastify/swagger` + Swagger UI at `/api/docs` |
| Tests            | Vitest                                    |

## Folder structure

```
mygrouptrip_backend/
├── prisma/
│   ├── schema.prisma                # Full data model
│   └── migrations/                  # `prisma migrate deploy` artifacts
│       └── 20260101000000_init/
│           └── migration.sql
├── src/
│   ├── config/env.ts                # Zod-validated env vars
│   ├── app.ts                       # Fastify bootstrap
│   ├── server.ts                    # entry point
│   ├── middleware/
│   │   ├── auth.ts                  # Cookie + Bearer + Emergent session
│   │   └── timing.ts                # X-Response-Time-ms + slow-request log
│   ├── modules/                     # Enterprise domain modules
│   │   ├── admin/                   # Admin: dashboard, agencies, hosts, kyc, trips, users, finance
│   │   ├── agency/                  # Travel agency: profile, media, booking, availability, settlement, chat, email, payout-clearance
│   │   ├── auth/                    # Register/login/OTP/Google/reset
│   │   ├── bookings/                # Order lifecycle (holds, confirm, cancel, refunds)
│   │   ├── business/                # Business entities / team members / RBAC
│   │   ├── chat/                    # Trip + departure chat (incl. WebSocket)
│   │   ├── checklist/ ├── convoy/ ├── expenses/ ├── gallery/
│   │   ├── guides/                  # Destination trip guides
│   │   ├── hosts/                   # Host onboarding & KYC (kyc.service.ts)
│   │   ├── notifications/ ├── polls/
│   │   ├── payments/                # Razorpay orders, verify, webhook, ledger, providers
│   │   ├── profile/ ├── sos/
│   │   ├── stories/                 # Trip stories feed
│   │   ├── tickets/                 # Event tickets & check-in
│   │   ├── tours/                   # Tour packages & departures
│   │   └── trips/                   # Peer-to-peer community trips + covers
│   ├── services/                    # Cross-cutting domain services
│   │   ├── authService.ts ├── eventService.ts ├── tripActivityService.ts
│   │   ├── emailService.ts ├── voiceService.ts ├── placesService.ts
│   │   ├── msg91.service.ts ├── searchConsole.service.ts
│   ├── routes/                      # Shared Fastify controllers (account, health, maps, voice)
│   ├── validators/schemas.ts        # Zod request/response schemas
│   ├── shared/                      # auth, cache, constants, database (prisma.client), errors, metrics, queue, telemetry, utils
│   ├── utils/                       # ids, geo, password, jwt, redisManager, rateLimits,
│   │                               # inviteCache, background, storage (R2), media, httpError,
│   │                               # roles, kycValidation, sessionToken, tripAccess, tripValidation, slug, logger
│   ├── websocket/
│   │   ├── manager.ts               # Room / channel managers
│   │   ├── wsAuth.ts                # JWT or session_token auth
│   │   ├── routes.ts                # /api/ws/* handlers
│   │   └── redisPubSub.ts           # Cross-instance broadcast
│   ├── jobs/                        # accountDeletionWorker, payoutClearanceWorker
│   └── templates/emails/            # Resend HTML templates
├── scripts/seed.ts                  # `npm run seed` seed admin user
├── tests/                           # Vitest suites (utils, security audits, staging smoke, events, agency, hosts, …)
├── Dockerfile
├── docker-compose.yml               # Local Postgres + Redis + API
├── .env.example
├── .eslintrc.json
├── .prettierrc
├── tsconfig.json
├── vitest.config.ts
└── package.json
```

## Quick start (local)

Requires Node 20+ and a reachable PostgreSQL instance (Supabase, Neon, or Docker).

```bash
cd mygrouptrip_backend
cp .env.example .env.local
#  fill in DATABASE_URL, DIRECT_URL, JWT_SECRET (min 16 chars) in .env.local

npm install
npm run prisma:generate
npm run prisma:migrate   # applies the initial migration to your DB
npm run seed             # (optional) creates the admin user

npm run dev              # http://localhost:8001, Swagger at /api/docs
```

## Quick start (Docker)

Spins up Postgres + Redis + the API in a single `up`:

```bash
cp .env.example .env.local
ENV_FILE=.env.local docker compose up --build
```

The API is available at `http://localhost:8001`, Swagger UI at
`http://localhost:8001/api/docs`.

## Configuration reference

All configuration is env-driven using `.env.local` (development) or `.env.production` (production). See `.env.example` for the full list template; the
important ones:

| Variable                    | Required        | Purpose                              |
| --------------------------- | --------------- | ------------------------------------ |
| `DATABASE_URL`              | ✅              | Prisma runtime connection (pgbouncer) |
| `DIRECT_URL`                | recommended     | Prisma migration connection          |
| `JWT_SECRET`                | ✅ (≥16 chars)  | HS256 signing key                    |
| `CORS_ORIGINS`              | recommended     | Comma-separated allow-list            |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` |            | Seeded on boot                       |
| `REDIS_URL`                 | optional        | If unset, in-memory fallback is used  |
| `GOOGLE_CLIENT_ID`          | needed for `/api/auth/google` |                        |
| `GOOGLE_MAPS_API_KEY`       | optional        | SOS  nearby places                  |
| `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET_NAME` | needed for gallery / voice / chat images | Cloudflare R2 |
| `R2_PUBLIC_URL`             | optional        | If unset, presigned URLs are returned |
| `RESEND_API_KEY`            | needed for OTP + welcome emails |                     |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | needed for Razorpay event ticket bookings | Payment gateway credentials |
| `RAZORPAY_WEBHOOK_SECRET`   | optional        | HMAC verification for `/api/events/razorpay-webhook` reconciliation |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | optional     | Service account email for Google Search Console API integration |
| `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` | optional | RSA Private key for Google Search Console service account JWT auth |
| `GOOGLE_SEARCH_CONSOLE_SITE_URL` | optional     | Target site URL (e.g. `https://www.mygrouptrip.in`) for Search Console query analytics |
| `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` | optional | Only if edge/frontend calls Supabase directly |

## Database & migrations

The initial migration is checked into `prisma/migrations/20260101000000_init/`.
On a fresh database:

```bash
npm run prisma:migrate
```

To evolve the schema in development:

```bash
npm run prisma:migrate:dev -- --name your_change
```

### Data model highlights

- **Public IDs are the primary keys** (`user_id`, `trip_id`, `msg_id`, `expense_id`, `poll_id`, `voice_id`, `notif_id`, `event_id`, `mp_id`, `sos_id`, `item_id`) — no separate internal numeric key, so the frontend contract is untouched.
- **Composite PKs** on `trip_members(trip_id, user_id)`.
- **Composite index** `(trip_id, user_id, ts DESC)` on `locations` — latest-per-user is served by a single `DISTINCT ON` query.
- **JSONB** for `polls.options`, `polls.votes`, `expenses.shares`, `expenses.selected_members`, `expenses.settled_by`, `checklist_items.completions`, `convoy_state.order`, `users.hidden_features`.
- **Foreign keys with `onDelete: Cascade`** everywhere — account deletion is one transaction.
- **Analytics & Attribution** — `AnalyticsSession`, `AnalyticsEvent`, `UserAttribution` for traffic acquisition, UTM source tracking, and non-blocking analytics.

## API endpoints

Every endpoint from the FastAPI backend is present at the same path, with the
same request body, response shape, and status codes. Complete OpenAPI spec is
served at `GET /api/docs`.

Quick summary (all under `/api`):

- **Auth** — `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/forgot-password`, `POST /auth/verify-reset-otp`, `POST /auth/reset-password`, `POST /auth/google`, `POST /auth/register/initiate`, `POST /auth/register/resend-otp`, `POST /auth/register/verify-otp`, `POST /auth/register/complete`
- **Analytics & SEO** — `POST /analytics/track` (Public ingestion), `GET /admin/analytics/overview` (Admin KPIs & trends), `GET /admin/analytics/acquisition` (Traffic channels), `GET /admin/analytics/search` (Google Search Console query metrics), `GET /admin/analytics/landing-pages` (Landing page traffic), `GET /admin/analytics/funnel` (Conversion funnel), `GET /admin/analytics/events` (Product taxonomy), `GET /admin/analytics/revenue` (Revenue attribution)
- **Profile** — `PUT /profile`, `PUT /profile/theme`, `PUT /profile/hidden-features`, `PUT /profile/location`
- **Trips** — `POST /trips`, `GET /trips`, `GET /trips/explore`, `GET /trips/public/:id`, `POST /trips/:id/join-request`, `GET /trips/:id/requests`, `PUT /trips/:id/requests/:uid`, `PUT /trips/:id/settings`, `POST /trips/:id/cover`, `POST /trips/:id/regenerate-invite`, `GET /trips/validate-invite/:code`, `GET /trips/:id`, `DELETE /trips/:id`, `POST /trips/join`, `POST /trips/:id/start`, `GET /trips/:id/members`, `POST /trips/:id/location`, `GET /trips/:id/dashboard`, `GET /trips/:id/distance-analysis`, `GET /trips/:id/regroup-suggestions`, `POST|GET /trips/:id/meeting-points`, `PATCH /trips/:id/destination`, `PATCH /trips/:id/my-vehicle`, `POST /trips/:id/complete`, `POST /trips/:id/cancel`, `POST /trips/:id/attendance`, `DELETE /trips/:id/members/:uid`, `POST /trips/:id/leave`, `GET /trips/:id/recap`, `GET /trips/:id/timeline`, `GET /trips/:id/notifications`
- **Chat** — `POST|GET /trips/:id/chat`, `PUT|DELETE /trips/:id/chat/:msg_id`
- **Notifications** — `GET /notifications`, `GET /notifications/unread-count`, `POST /notifications/:id/read`, `POST /notifications/read-all`
- **Account** — `DELETE /account`
- **Convoy** — `GET|POST /trips/:id/convoy(/start|/stop|/order|/events)`
- **SOS** — `POST|GET /trips/:id/sos`, `POST /trips/:id/sos/:sos_id/resolve`, `POST /trips/:id/sos/places`
- **Expenses** — `GET|POST /trips/:id/expenses`, `GET /trips/:id/expenses/summary`, `DELETE /trips/:id/expenses/:expense_id`, `POST /trips/:id/expenses/:expense_id/settle`, `POST /trips/:id/expenses/settlement`
- **Polls** — `GET|POST /trips/:id/polls`, `GET|DELETE /trips/:id/polls/:poll_id`, `POST /trips/:id/polls/:poll_id/vote`, `POST /trips/:id/polls/:poll_id/close`
- **Checklist** — `GET|POST /trips/:id/checklist`, `POST /trips/:id/checklist/toggle/:item_id`, `PATCH|DELETE /trips/:id/checklist/:item_id`, `POST /trips/:id/checklist/apply-template`, `GET /checklist/templates`
- **Gallery** — `POST /trips/:id/gallery/upload`, `GET /trips/:id/gallery`, `GET /trips/:id/gallery/recent`, `GET /gallery/summary`, `DELETE|PATCH /gallery/:image_id`
- **Maps** — `GET /maps/route`
- **Stories** — `GET /stories/feed`, `POST /stories/posts`, `PUT /stories/posts/:post_id`, `DELETE /stories/posts/:post_id`, `POST /stories/upload`, `POST /stories/posts/:post_id/like`, `GET|POST /stories/posts/:post_id/comments`, `GET /stories/posts/:post_id/share`

- **Voice** — `GET|POST /trips/:id/voice`, `GET|DELETE /trips/:id/voice/:voice_id`
- **Travel Agency Marketplace (Active Core)** —
  - Profile & Onboarding: `GET /agency/me`, `PUT /agency/draft`, `POST /agency/submit`, `GET /agency/public/:id`
  - Dashboard & Departures: `GET /agency/dashboard`, `GET /agency/trips`
  - Bank Account & Verification: `GET /agency/bank-accounts`, `POST /agency/bank-account/add`, `PUT /agency/bank-account/:id`, `POST /agency/bank-account/:id/verify`, `POST /agency/bank-account/:id/set-primary`, `DELETE /agency/bank-account/:id`
  - Bookings & Holds: `POST /agency/trips/:tripId/create-order` (10-min hold + Razorpay order), `POST /agency/trips/:tripId/verify-payment` (idempotent signature check + confirmation), `GET /agency/bookings/my`
  - Cancellations & Refunds: `GET /agency/bookings/:orderId/refund-preview`, `POST /agency/bookings/:orderId/cancel`
  - Financial Ledger & Settlements: `GET /agency/settlements/summary`
  - Customer Inquiries & Chat: `GET /agency/conversations`, `POST /agency/conversations`, `POST /agency/conversations/:id/messages`, `DELETE /agency/conversations/:id`
- **Admin Agency Management & KYC Review** — `GET /admin/agencies`, `POST /admin/agencies/:agencyId/review` (actions `approve`, `reject`), `POST /admin/agencies/:agencyId/delete`, `PUT /admin/agencies/:agencyId/commission`
- **Events & Ticketing (Future Scope)** — `POST /events`, `GET /events/explore`, `GET /events/:event_id`, `POST /events/:event_id/book`, `POST /events/:event_id/create-payment-order`, `POST /events/:event_id/verify-payment`, `POST /events/bookings/:booking_id/cancel`, `POST /events/razorpay-webhook`, `GET /events/my-bookings`, `GET /user/payment-history`, `POST /events/:event_id/check-in`, `POST /events/:event_id/announcements`, `POST /events/:event_id/reviews`, `PUT|DELETE /events/:event_id`
- **Event Host Platform & Payouts (Future Scope)** — `GET /host/profile`, `POST /host/onboarding/draft`, `POST /host/onboarding/submit`, `GET /host/dashboard`, `GET /host/bank-accounts`, `POST /host/bank-account/add`
- **Admin Host Management & KYC Review (Future Scope)** — `GET /admin/hosts` (with status filters `all`, `pending`, `verified`/`approved`, `failed`/`rejected`), `POST /admin/hosts/:hostId/review` (actions `approve`, `reject` with required `rejection_reason`), `POST /admin/hosts/:hostId/delete` (deletes host profile and resets user role to standard `user`)
- **Health** — `GET /`, `GET /debug/ws-path/:trip_id`

Error response format matches FastAPI exactly:

```json
{ "detail": "Not a member" }
```

## WebSocket protocol

Identical paths, event names, and payload shapes as the FastAPI backend:

| Path                                     | Purpose                                         |
| ---------------------------------------- | ----------------------------------------------- |
| `/api/ws/chat/:trip_id`                  | Chat room (send/edit/delete messages)           |
| `/api/ws/trips/:trip_id/chat`            | Alias (legacy)                                  |
| `/api/ws/trip/:trip_id`                  | Unified trip room — location, sos, convoy, polls, checklist, voice, gallery |
| `/api/ws/trips/:trip_id/track`           | Alias (legacy)                                  |
| `/api/ws/notifications`                  | Per-user notification channel                   |

Authenticate with `?token=<jwt_or_session_token>`. Rejection close codes:
`4401` (unauthenticated), `4403` (not a member of this trip).

Client-to-server events (chat): `ping`, `message`, `edit`, `delete`.
Client-to-server events (trip room): `ping`, `location`.

Server-to-client events include `connected`, `pong`, `message`, `message_edited`,
`message_deleted`, `location`, `notification`, `sos`, `sos_alert`, `sos_resolved`,
`convoy_started`, `convoy_stopped`, `convoy_order`, `poll_created`, `poll_vote`,
`poll_updated`, `poll_deleted`, `checklist_created`, `checklist_updated`,
`checklist_deleted`, `voice_uploaded`, `voice_deleted`, `error`.

## Deployment notes

- **Supabase pooling**: Point `DATABASE_URL` at the pgbouncer (port 6543) URL
  for runtime, and `DIRECT_URL` at the direct (port 5432) URL for migrations.
- **Cookies**: `access_token` is `HttpOnly; Secure; SameSite=None; Path=/`.
  Your frontend must be served over HTTPS in production for the cookie to be
  sent cross-origin (React on `localhost:3000`  API on `localhost:8001` works
  because `SameSite=None` requires `Secure`, which browsers relax for
  `localhost`).
- **Reverse proxy**: The app calls `trustProxy: true`, so `X-Forwarded-For`
  is honored for rate limiting behind K8s / Cloudflare.
- **WebSockets**: If you're behind a proxy, make sure it forwards
  `Upgrade`/`Connection: upgrade` headers. Nginx: `proxy_set_header Upgrade $http_upgrade;`
- **Scaling out**: Rate limiter, invite cache, and WebSocket presence are
  memory-local. Configure `REDIS_URL` and, if you need multi-instance
  WebSocket fan-out, front the deployment with a sticky-session load
  balancer (matches the FastAPI behavior).

## Testing

```bash
npm test         # runs Vitest regression suite (utils, security audits, staging smoke)
npm run test:watch   # watch mode
npm run lint     # ESLint (TypeScript + Prettier)
npm run format   # rewrite files with Prettier
```

## Troubleshooting

**`prisma migrate deploy` fails with "prepared statement already exists"** —
you're pointing `DATABASE_URL` at pgbouncer instead of `DIRECT_URL`. Prisma
migrations always want the direct connection.

**Google sign-in returns 500 `GOOGLE_CLIENT_ID not configured`** — set
`GOOGLE_CLIENT_ID` in `.env` and restart.

**Image / voice uploads return 400 "Gallery storage is not configured"** —
you're missing R2 credentials. Add `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` (and optionally `R2_PUBLIC_URL`).

**`Redis disabled (in-memory fallback active)`** in the logs — expected when
`REDIS_URL` is empty. The rate limiter and invite cache automatically switch
to a process-local dict; behaves identically for a single instance.

---

Original FastAPI implementation © 2025 MyGroupTrip.
Node.js rewrite: preserves 100% of API + WebSocket contract.
