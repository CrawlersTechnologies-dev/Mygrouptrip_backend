# Security, Multi-Tenant Isolation & Regression Testing Rules

These rules are permanent engineering requirements for the MyGroupTrip platform. All AI agents, contributors, and automated routines working in this repository must strictly adhere to these principles when designing, reviewing, modifying, or testing code.

---

## 1. Core Principles

### Rule 1: Private Sensitive Data by Default
* All storage objects containing KYC, identity cards (PAN, Aadhaar, Passport), bank account proofs, tickets, attendee lists, traveler PII, and private trip albums must reside in private buckets (e.g., Cloudflare R2 / AWS S3 with public access blocked).
* Direct public CDN or bucket URLs must never be generated, accepted, or exposed for private resources.

### Rule 2: Server-Side Ownership & Tenant Authorization
* Every read, write, update, sign, or delete operation on sensitive resources must explicitly verify that the authenticated user (`req.user.user_id`) or business tenant (`req.user.agency_id` / `host_id`) has legitimate authority over that entity.
* Never execute queries scoped solely by primary key (`where: { id }`) when handling tenant or user-specific records. Always compound-scope:
  ```ts
  // ✅ Correct: Scoped by tenant / owner
  prisma.departure.findFirst({
    where: { departure_id, host_id: req.user.agency_id }
  });

  // ❌ Insecure: IDOR vulnerability
  prisma.departure.findUnique({
    where: { departure_id }
  });
  ```

### Rule 3: Never Trust Client-Provided Attributes
* The backend must never trust client-supplied:
  - Storage keys or raw object paths
  - Ownership or tenant IDs (`agency_id`, `host_id`, `user_id` passed in request bodies)
  - Financial amounts, prices, fees, or currency
  - User roles or permission levels
  - Payment transaction status or fulfillment flags
  - Community trip or agency membership states
* All context must be derived exclusively from the verified session / JWT identity and validated against database state.

### Rule 4: Private Documents Architecture
* Frontends send only logical document or media IDs (`document_id`, `media_id`).
* The backend queries the database, verifies ownership and tenant authorization, retrieves the internal storage key, and generates an ephemeral pre-signed URL (TTL: 5 to 15 minutes max).
* Pre-signed URLs must never be stored as permanent columns in the database.

### Rule 5: Strict Multi-Tenant Agency & Business Isolation
* Agency A must never have read, write, or mutation access to Agency B's:
  - Departures, manifests, and schedules
  - Bookings, payments, and financial settlements
  - Customer contact records and traveler lookups
  - Tickets and check-in counters
  - KYC filings and bank credentials
* Cross-tenant attempts must be rejected with HTTP `403 Forbidden` (or HTTP `404 Not Found` where entity existence masking is appropriate).

### Rule 6: Explicit Action-Level RBAC
* Team roles (`OWNER`, `ADMIN`, `MANAGER`, `STAFF`) must have clearly delineated permissions:
  - `OWNER`: Full administrative, financial, banking, and membership control.
  - `ADMIN`: Operational and team management; cannot reassign ownership or alter root banking credentials without owner confirmation.
  - `MANAGER`: Trip and departure publishing, pricing adjustments, manifest exports, booking modifications.
  - `STAFF`: Ticket check-in, customer manifest check-off, operational departure day tasks. STAFF must never have management permissions (e.g. payout updates, bank account alterations, team invitations, or status overrides).
* Capabilities must be checked server-side on every route handler and service invocation.

### Rule 7: Approved Trip Membership Boundary
* For community and private trips, users in `PENDING`, `REJECTED`, `REMOVED`, or `LEFT` states must have zero access to:
  - Live GPS tracking coordinates and route telemetry
  - WebSocket chat rooms and broadcast channels
  - Private trip photo galleries and media uploads
  - Shared expenses, split ledgers, and settlement balances
  - SOS alerts and emergency contacts
* Only confirmed, active members (`ACCEPTED` / `APPROVED`) may join real-time rooms or read trip data.

### Rule 8: Cache & Redis Must Never Grant Authorization
* Cache and Redis layers exist strictly for performance acceleration.
* A cache hit must never bypass database-level permission, status, or revocation checks.
* User privilege changes (e.g. role demotion, account suspension, team removal) must immediately invalidate relevant cache keys.

### Rule 9: Fail-Closed, Idempotent Payment Processing
* Webhook endpoints must verify cryptographic signatures prior to parsing or processing payloads.
* If a signature is invalid, missing, or mismatched, processing must immediately abort with HTTP `401/400`.
* Inactive gateways (e.g. Cashfree) must remain disabled and fail closed. Active gateways (Razorpay) must enforce signature verification, timing attack resistance, and idempotent event handling (preventing double booking/fulfillment).

---

## 2. Regression Testing & Engineering Workflow

### Rule 10: Permanent Negative Regression Tests
* Every discovered or reported security vulnerability must receive a permanent automated negative test.
* Tests must explicitly assert non-happy-path responses:
  - Unauthenticated requests receive HTTP `401 Unauthorized`.
  - Cross-tenant or unauthorized role requests receive HTTP `403 Forbidden`.
  - Missing or foreign entities receive HTTP `404 Not Found`.
  - Tampered signatures or unverified requests fail closed.
* Regression tests reside permanently in the test suite and must run on every CI/pre-commit pipeline.

### Rule 11: Standard Security Remediation Workflow
All security fixes must follow this strict sequential lifecycle:
1. **Reproduce**: Confirm the vulnerability with a reproducible proof-of-concept.
2. **Failing Regression Test**: Write an automated test reproducing the exact flaw; verify that the test fails against existing code.
3. **Minimal Fix**: Implement the targeted fix addressing the root cause without touching unrelated modules.
4. **Focused Test Run**: Verify the regression test passes.
5. **Full Suite Run**: Run the entire backend test suite to ensure zero unintended side effects.
6. **Typecheck & Build**: Run `npx tsc --noEmit` and build routines to confirm total type safety.

### Rule 12: Never Weaken Security Tests
* Never loosen assertions, skip tests, or delete negative checks simply to make a test suite green.
* If a test fails, fix the underlying code or correct an inaccurate expectation—never weaken the security boundary.
