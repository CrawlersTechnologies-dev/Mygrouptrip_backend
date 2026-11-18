# Security & Critical Issue Review — 2026-09-22

Audit of the MyGroupTrip backend (Fastify + Prisma + TypeScript). Every finding was verified against source.

## CRITICAL / HIGH

### 1. Default admin credentials + forced re-seed on every boot
- `src/config/env.ts:34-35` — `ADMIN_EMAIL`/`ADMIN_PASSWORD` default to `admin@mygrouptrip.in` / `admin123`.
- `src/server.ts:42-49` — on every boot `seedAdmin()` re-forces `role:'admin'` and **resets the password hash**.
- Impact: if prod relies on the env default, a known super-admin account is always login-able via `/auth/login`.
- Fix: require `ADMIN_PASSWORD` to be set (fail boot, no default); stop resetting the hash if the admin already exists.

### 2. Payment signature/webhook bypass in non-prod via hard-coded secrets
- `src/modules/payments/providers/razorpay.provider.ts:73-87, 89-102` — fall back to known constants `rzp_test_dev_secret` / `rzp_test_dev_webhook_secret`.
- `src/modules/payments/webhook.service.ts:76-101` — skips signature verification entirely in non-prod when no secret/signature present.
- Impact: any staging/preview env touching real data can have orders fulfilled or signatures forged.
- Fix: remove hard-coded fallbacks; require explicit config in every environment.

### 3. `verifyAgencyTripPayment` IDOR — no order/owner binding
- `src/modules/agency/agency-booking.service.ts:246-317` — accepts client-supplied `order_id`/`razorpay_order_id`, never checks `order.user_id === params.user_id`.
- Impact: any user can confirm/impersonate another user's pending tour order; seats can be consumed under the wrong identity.
- Fix: bind the authenticated user to `order.user_id`.

### 4. Weak OTPs (`Math.random`) + bypassable IP rate limiting
- `src/modules/auth/auth.service.ts:621, 1076-1078` — 6-digit reset/registration OTPs generated with `Math.random()` (not CSPRNG).
- `src/app.ts:58` — `trustProxy: true`; `src/utils/rateLimit.ts:16` keys on `request.ip`, which honors spoofable `X-Forwarded-For`.
- Impact: a direct-origin attacker can brute-force OTPs -> password-reset account takeover.
- Fix: `crypto.randomInt` for OTPs; per-account rate limiting; only trust proxies you control.
- Status (29 October 2026): OTPs use `crypto.randomInt`. Rate limits now add an account-wide bucket that changing IP does not reset, and phone formats share one bucket. Every OTP has a per-account guess cap. See "29 October 2026: login security fixes" below. `TRUSTED_PROXIES` is still unset in staging.

### 5. KYC self-verification bypasses admin moderation
- `src/modules/hosts/kyc.service.ts:16-28` — any valid-format PAN sets `hostProfile.status='verified'` with no admin review (route: `src/modules/hosts/hosts.routes.ts:66-70`).
- Impact: self-grants verified-host status; self-clears an existing suspension.
- Fix: require admin review before `verified`; never let user submission clear suspended/rejected status.

### 6. Any user can become an operator and sell on unapproved status
- `src/modules/agency/agency-profile.service.ts:266-297` — `/agency/start` bumps `role:'host'` unconditionally.
- `src/modules/trips/services/tripCrud.service.ts:20-72` — trip creation accepts `draft/submitted/under_review` profiles.
- `src/modules/tours/seat-hold.service.ts:49` — seat-hold/checkout never requires `host.status === 'approved'`.
- Impact: unapproved operators can create live, bookable commercial inventory.
- Fix: gate operator capabilities on `hostProfile.status === 'approved'`.

### 7. Arbitrary-byte uploads with attacker-controlled Content-Type to public CDN
- `src/modules/profile/profile.service.ts:29-51` (avatar), `src/modules/agency/agency-media.service.ts:329-412` (media/logo), `src/modules/trips/utils/tripMedia.ts:21-48` (covers), `src/modules/stories/mediaService.ts:158-183` (video) — accept raw base64 + client MIME, no magic-byte/size validation.
- `src/utils/storage.ts:73` — `avatars/`, `agency-media/`, `stories/`, `trip-covers/` are public prefixes, served from the media CDN.
- Impact: HTML/SVG-with-script can be hosted under the app's CDN (self-XSS/phishing/storage abuse). On R2 failure the full base64 data-URL is persisted to DB and returned to clients.
- Fix: route all base64 uploads through `sharp` re-encode + content sniffing; bound sizes; never persist raw base64 data-URLs.

## MEDIUM

### 8. Guide assign/unassign has zero authorization
- `src/modules/guides/guides.routes.ts:31-42`, `src/modules/guides/guides.service.ts:144-207` — any authenticated user can assign/unassign guides to/from anyone's trips.
- Fix: require trip leader / host / admin ownership.

### 9. Event data integrity
- `src/modules/events/events.service.ts:626-639` — `postAnnouncement` lets any user post an announcement to any event.
- `src/modules/events/events.service.ts:541-589` — `duplicateEvent` copies any event (incl. ticket pricing) with no ownership check.
- `src/modules/events/events.routes.ts:16` — `GET /events/:event_id` (optional auth) has no visibility filter (draft/private events leak).
- Fix: enforce host ownership + status/visibility filters.

### 10. Settlement disclosure
- `src/modules/hosts/payout.service.ts:123-130` — ignores the user id entirely; any authenticated user can read settlement aggregates for any event.

### 11. Business-team mass assignment
- `src/modules/business/business-team.routes.ts` passes `request.body as any`; `src/modules/business/business-team.service.ts:260,303` sets roles with no Zod/role whitelist. Draft host gets full OWNER capability.

### 12. CSRF surface
- `src/middleware/auth.ts:252` — auth cookie is `SameSite=None`; no CSRF token / Origin check on state-changing routes.

### 13. `/analytics/track` unauthenticated with arbitrary `user_id`
- `src/modules/admin/analytics.routes.ts:72-101` — anyone can inject sessions/attribution for any user, no rate limit.

## LOW

### 14. Weak member verification
- `verifyMember` is existence-only in gallery/expenses/polls/checklist/convoy, vs. chat's stricter approved-membership gate.

### 15. JWT stored in plaintext
- `src/modules/auth/auth.service.ts:63` — full access-token stored as `session_token`. Prefer hashing server-side.

### 16. Large body limits
- `src/app.ts:60` — global `bodyLimit: 50MB`; stories video up to 100MB (storage-abuse / clog vector).

## Priority fix order
1 -> 4 (auth takeover), -> 2/3 (payment integrity), -> 5/6 (operator provisioning), -> 7 (CDN abuse), then MEDIUMs.

## Control added: dedicated private R2 bucket for KYC / personal data

Added 2026-09-23 to satisfy "private storage must fail closed — KYC must never
fall back to the public bucket":

- New env `R2_PRIVATE_BUCKET_NAME` (`mgt-private`) segregates sensitive data
  (KYC documents, identity verification photos, chat/voice payloads, agency
  PAN/GST/business docs) from the public `mygrouptrip-media` CDN bucket.
- `src/utils/storage.ts` (`getBucketForKey`) FAILS CLOSED: private keys throw
  when the private bucket is unconfigured; they never resolve to the public
  bucket. Private uploads go through the explicit `uploadPrivateBytes` API and
  are stored with `CacheControl: private, no-cache, no-store`.
- Standardized key layout `kyc/tour_operators/{operatorId}/{docType}/{shortId}.{ext}`
  (`pan`, `gst`, `business-registration`, `verification`); `verifyKeyOwnership`
  understands the nested layout (plus the legacy `kyc/agencies/...` type folder
  so pre-layout-change objects still resolve); keys contain no PII.
- Permanent DB fields store plain object keys only; short-lived signed URLs
  (900s) are generated on demand AFTER `verifyKeyOwnership` authorization
  (`resolveSecureUrl`), and stored signed/CDN URLs are normalized back to keys
  on save.
- Runtime never creates buckets in production — `ensurePrivateBucket` verifies
  via `HeadBucket` and fails closed; bucket creation is an admin/infra operation
  (Cloudflare R2 dashboard). Dev/test may lazily create the bucket.

## 2026-10-26 payment implementation follow-up

The first Cashfree payment-correctness patch closes event ticket-selection/quantity bypasses, pending-event booked projections, null client confirmation and generic admin online status mutation. Cashfree event fulfillment now checks authoritative provider order/payment amount and currency and records the actual payment ID. Permanent tests are `tests/payment_r1_integrity.test.ts` and `tests/payment_r1_cashfree.test.ts`.

Cashfree PG and Secure ID code are separated under `src/integrations/cashfree/`; historical Razorpay code is isolated under `src/integrations/legacy/razorpay/`. New checkout has no Razorpay fallback. Secure ID no longer fabricates verification success or uses PG credentials.

These changes do not resolve the remaining bank save/PII/primary-account, KYC status, webhook recovery, refund or payout findings. See `/Users/APPLE/Desktop/mygrouptrip/docs/audits/PAYMENT_IMPLEMENTATION_PROGRESS.md` for the verification results and remaining work. No production deployment or migration was performed.

### 26 October 2026: bank review/save follow-up

New reviewed bank saves require a short-lived signed Cashfree receipt bound to actor, business, account, IFSC and environment, plus explicit confirmation. Client verification flags are rejected, missing returned names/references fail closed, and bank-account serialization no longer exposes the raw account number. Reviewed saves lock the host row and prevent receipt replay through a stable consumed-receipt account key. Durable verification audit/environment storage, legacy bank mutation concurrency, KYC side effects and payout eligibility remain open. Details and baseline-comparison evidence: `/Users/APPLE/Desktop/mygrouptrip/docs/audits/BANK_REVIEW_SAVE_PROGRESS.md`. No migration or deployment performed.

### 26 October 2026: admin settlement controls follow-up

Admin-only Off/Preview configuration and scoped local holds now require reasons, reviewed revisions and transactional audit updates. Generic settings cannot change reserved settlement keys. Previews expose masked recorded recipients and unreconciled snapshots, always with releases disabled. Legacy commands can no longer assign provider success/failure/submission from a typed reference; the clearance worker no longer promotes aged records to eligible. Local holds do not claim to stop Cashfree-side settlements. Provider evidence, deferral configuration, daily budgets and approval roles remain release prerequisites. See `/Users/APPLE/Desktop/mygrouptrip/docs/audits/ADMIN_SETTLEMENT_CONTROLS_PROGRESS.md`. No migration, provider action or deployment performed.

### 27 October 2026: payout audit corrections

Payout planning now re-reads Cashfree PG refunds before using the booking balance. The original order/payment/environment is checked, cumulative refunds are persisted under booking locks, pending or inconsistent evidence blocks planning, and stale proof cannot reduce a recorded refund. Signed refund deliveries reconcile the full list without sharing payment-level idempotency markers. Provider requests occur outside database transactions.

Admin recovery requires a fresh terminal FAILED/REJECTED Payouts response with matching identity/amount and no bank reference or prior completion. The retired attempt is archived atomically with a new reference and audit reason; repeated/stale recovery requests fail. Unknown outcomes, reversals and paid transfers cannot be reset. Contradictory events for retired attempts hold the partner without overwriting a replacement transfer. Original recipient/percentage, deadlines, evidence, approval, pause and budget controls still apply. Historical budget reservations are retained conservatively.

Reconciliation and the admin departure selector now paginate; the selector also searches by title/reference. Approval re-evaluates eligibility before returning the refreshed UI state. The additive `20261027010000_payout_recovery_attempts` migration is prepared, not applied. See `/Users/APPLE/Desktop/mygrouptrip/docs/audits/PAYOUT_AUDIT_FIXES_2026-10-27.md` for verification and deployment prerequisites. No live transfer, shared database migration or production deployment was performed.

### 27 October 2026: sandbox workflow and checkout follow-up

Checkout now preserves explicit zero and rejects unavailable prices; client quote comparison uses the authoritative server total before holds/order creation. Cashfree PG rejects invalid/sub-minimum amounts before HTTP. The website validates returned totals before opening the gateway. Local sandbox-only configuration is enforced across PG, Easy Split, Payouts and Secure ID. Secure ID IFSC no longer falls back to Razorpay or a fabricated prefix match; cache entries are environment-scoped.

Admin-only reasoned preview runs and current-process worker health are exposed without credentials. Scheduled Preview prepares plans without dispatch; Off stops new scheduled preparation. Partner stage ledgers remain scoped to the owner and show real UTRs/dates only. Evidence review permissions, stale revisions and final-submission locks have regression coverage. Automatic transfers remain disabled.

Verification: 943 backend tests passed, 38 skipped, TypeScript passed, lint 0 errors/2,439 warnings; 42 website/admin and 12 partner browser checks passed with mocked APIs. Actual PG sandbox reads passed; Secure ID rejected a production secret and dedicated Payouts sandbox credentials are absent. No live transfer, deployment or shared-database migration occurred. Full scope, evidence and remaining integration checks: `../../docs/audits/CASHFREE_SANDBOX_WORKFLOW_2026-10-27.md`.

### 27 October 2026: explicit staging credentials and PostgreSQL verification

Authorized sandbox keys were assigned to separate Secure ID and Payouts settings in ignored `.env.staging`, with the working PG sandbox credentials. The file is mode 0600. Explicit `DEPLOY_ENV=staging` loading now takes precedence over the production file and unconditionally enables the Cashfree sandbox-only guard. Regressions cover staging selection with NODE_ENV=production and attempts to disable the staging guard.

All migrations applied to a disposable loopback PostgreSQL 16.14 database. Twenty-four real-database integration tests passed, including competing staged-payout dispatches, 60/40 accounting, evidence gating and negative-money constraints; provider calls remained mocked. Two obsolete account integration expectations were aligned with the current P+12-digit reference and operator-status response contracts. Shared migrations remain unapplied.

The user authorized sandbox API key generation and a specific Test IP allowlist update. That IP appeared Active in both product dashboards; a later API request used a second IP. Addition of the second IP was authorized but not performed because Work browser control remained disabled. Secure ID/Payouts return HTTP 403; PG sandbox reads pass. No authentication method change, production setting change or automatic transfer activation occurred. See `../../docs/audits/CASHFREE_STAGING_SETUP.md` and the latest sandbox report.

### 27 October 2026: KYC flow audit and approval boundary corrections

Application approval no longer grants bank verification, and manual admin bank verification is blocked in favor of the Cashfree review/save path. Admin decision validation now rejects unknown actions and missing rejection/correction reasons. Bank rejection responses mask account numbers. Agency draft/submission now rejects suspended/rejected/blocked accounts; the legacy PAN endpoint rejects reviewed PAN replacement; GSTIN/PAN mismatch is rejected. Generic host queues include NULL professional types and case-insensitive status filters. Partner/admin UI no longer infers bank verification or invites terminal rejected accounts to resubmit.

Verification: 958 backend tests passed, 40 skipped; TypeScript passed; lint 0 errors/2,447 warnings; partner units 107 passed; KYC/bank mocked browser checks 10 passed; website/partner builds passed.

Still open: multi-write KYC decisions/submissions need transactions and immutable reviewed revisions; KYC raster uploads forward original bytes and existing external references can bypass private-object ownership checks; PDF validation is header-only; manual PAN approval is not a Cashfree PAN/GST identity check. These are not resolved by the bank-verification corrections. Full evidence/scope: `../../docs/audits/KYC_FLOW_AUDIT_2026-10-27.md`. No deployment, shared migration or real identity submission occurred.

### 27 October 2026: registration-dependent address validation

Partner submissions now require an office address for non-proprietorship business types, including when a caller omits an existing LLP type. Sole-proprietorship aliases retain the optional address rule. The address is persisted in draft data and returned to the owner; draft saves allow incomplete data. PAN labels are contextual UI guidance, not provider verification. Verification: 970 backend tests passed, 40 skipped; TypeScript passed; lint 0 errors/2,448 warnings; partner unit tests 118 passed; desktop/mobile mocked browser tests 6 passed; partner build passed. Existing atomic-review/upload/provider KYC findings remain open. See `../../docs/audits/PARTNER_ONBOARDING_FORM_2026-10-27.md`.


### 29 October 2026: payout ledger and legacy refund arithmetic

Legacy trip finalization and settlement summaries now use the same captured-gross calculation: retained paid orders plus fully refunded orders form gross collections; refunds are deducted once; commission uses the retained orders’ recorded snapshots (with the existing legacy rate fallback). New payout snapshots persist refunded_amount, and repeated finalization returns the recorded refund instead of inventing zero. Existing snapshots are not recalculated or rewritten. Their other recorded differences are exposed as historical adjustments requiring finance review.

The owner-scoped ledger includes batched, owner-scoped trip/departure/event names and departure dates. Advance/final rows expose the plan’s gross, commission, refund and net totals explicitly as shared departure totals, separately from each stage amount. The ledger distinguishes planned obligations from transfers, preserves real bank UTR evidence and reversal history, masks bank accounts, and labels missing tax/environment evidence instead of fabricating it. Partner response validation fails closed on invalid shapes, dates, duplicate records or invalid money. Failed/reversed payouts are never presented as paid; clipboard success waits for the actual write.

Verification: backend and partner full unit suites, TypeScript and backend lint checked; targeted regression tests cover refund arithmetic, frozen historical differences, ownership-scoped sources, planned/reversed stages, missing UTRs and malformed partner responses. Signed-in localhost page verified with an empty ledger. Automatic settlement configuration, provider transfer code, existing financial records and database schema were not changed; no transfer, deployment or shared migration was initiated.

### 29 October 2026: admin team roles

Admin access gained a second level stored in `users.admin_role` (`SUPER_ADMIN` | `ADMIN`); `users.role = ADMIN` still gates the Control Center. Missing or unknown values resolve to `ADMIN`, never `SUPER_ADMIN`. Migration `20261029120000_admin_team_roles` backfilled every existing admin as `SUPER_ADMIN` (no access was reduced), and `seedAdmin` keeps `ADMIN_EMAIL` a Super Admin. Only Super Admins can grant, change or revoke admin access (`/api/admin/team`, and the legacy `PUT /api/admin/users/:userId/role`, which previously let any admin promote anyone). Admins cannot change their own role; the last Super Admin cannot be demoted or removed, enforced under a row lock; agency/host owners, active business-team members and inactive accounts cannot be promoted. Every change writes an `admin_audit_logs` row with the previous and new role and the request IP. Role changes take effect on the next request because the role is read from the database each time. Regular admins keep all other Control Center permissions; finer-grained roles (finance, support, etc.) are not yet enforced.

Verification: backend TypeScript, lint (0 errors) and full suite (1,013 passed) checked, with `tests/admin_team_roles.test.ts` covering the guard, eligibility, self-change and last-Super-Admin rules; mocked browser tests cover the Team & Roles screen for Super Admins and regular admins. The migration was applied to the shared Supabase database with the owner's approval.

### 29 October 2026: custom admin roles

Super Admins can define named roles in `admin_role_definitions` (name, description, list of Control Center sections) and assign one through `users.admin_role = CUSTOM` plus `users.admin_role_id`. Migration `20261029160000_admin_custom_roles` only adds the table, a nullable column and a `RESTRICT` foreign key; no existing row changes, so existing Super Admins and Admins keep full access (checked after the migration: 49 users, none with a custom role, one Super Admin). Built-in names are reserved, role names are unique case-insensitively, each role needs at least one section, and a role still assigned to someone cannot be deleted. Custom-role admins are enforced on the server: `adminSectionGuard` maps every `/api/admin/*` route (including analytics) to a section and fails closed with 403 for unmapped routes or sections the role lacks. They also do not inherit platform-wide ownership bypasses in trips, events, bookings, departures, payouts or guides; those now use `hasFullAdminAccess`, which is true only for Super Admins and Admins. Team management stays Super Admin only. Create, update and delete of roles are written to `admin_audit_logs`. The web Control Center hides sections a custom role cannot open and shows a no-access screen, but the server checks are the boundary.

Verification: backend TypeScript and lint (0 errors), full suite (1,021 passed, 24 skipped), including role-resolution, route-mapping, section-guard, role CRUD and HTTP 403 tests; mocked browser tests (8 passing on desktop and mobile) cover creating a role, assigning it and the restricted sidebar. Applied to the shared Supabase database with the owner's approval.

### 29 October 2026: admins who are also partners

At the owner's request, one account may now be both an agency or host partner and an admin. Partner onboarding previously rewrote `users.role` to host, which silently ended an admin's Control Center access (seen on one account the same day). Admin access is now resolved from `users.role = ADMIN` as before, or, for any other role, from an explicit stored `users.admin_role` (`SUPER_ADMIN`, `ADMIN`, or `CUSTOM` with a linked role); unknown values and partners without a team role stay out. Granting admin access to a partner, removing it, onboarding and admin agency deletion no longer overwrite the other side's `users.role`. Admins cannot approve, reject or change their own agency or host profile: every non-read `/api/admin/*` request whose `agencyId` or `hostId` parameter matches the caller's user ID, own host profile or active business memberships returns 403. The public "Verified" badge still applies only to `users.role = ADMIN`. Before the change, the only row affected was that one account, and no data was rewritten.

Verification: backend TypeScript and lint (0 errors), full suite (1,028 passed, 24 skipped), with tests for partner role resolution, partner grant and removal, onboarding, the own-partner guard and HTTP access for a partner with a custom role; 12 admin-team browser tests and 267 related navigation and admin browser tests passing.

### 29 October 2026: admin "Pay now" for departure payouts

At the owner's request, a full Admin or Super Admin can release either stage of a tour-departure payout at any time with `POST /api/admin/finance/payout-stages/:id/pay-now` (reviewed `snapshot_hash` plus a 5–500 character reason). It skips only the waiting steps: the advance deadline, departure completion, approved evidence, the clearance period, the separate approval step and the requirement for AUTOMATIC mode. It shares the automatic worker's reservation code, so the Payouts activation flags, the global pause, trip and partner holds, partner approval and verified KYC, the verified bank fingerprint for the Payouts environment, Cashfree-paid booking evidence, the reviewed amount hash, the per-release and daily limits, real partner contact details, the row locks and the one-time transfer reference all still apply. The final balance still requires a Cashfree-confirmed advance. Custom-role admins get 403 even with Finance access. Admins who own or belong to the paid agency get 403 for Pay now and for stage approval. Each release writes `MANUAL_RELEASE_PAYOUT_STAGE` with the admin, the reason and the amount, and records the admin as the stage approver. Events and older agency trips still have no Cashfree payout path, and their manual initiate and mark-paid routes still return 409. No schema, environment flag or existing record was changed, and no transfer was sent.

Verification: backend TypeScript and lint (0 errors), full suite (1,040 passed, 24 skipped). Mocked tests cover early advance, early final balance, double submission, pause, switched-off flags, limits, daily budget, holds, stale amounts and own-agency release and approval. Mocked browser tests (6 passing on desktop and mobile) cover the confirm popup, cancel and the hidden button for custom roles.

Follow-up, same day: `GET /api/admin/finance/settlements` now derives each departure's status from its payout stages when a plan exists (Processing, Failed, Advance paid or Settled, with the paid amount and latest UTR), and shows `NO_EARNINGS` for a departure with no stage activity and no net earnings instead of the older Processing or Eligible label. Both are read-only: no stored row changes, and the stage query falls back to the old status if the payout tables are missing. The admin list hides Pay for settled and zero-earning trips, and pages 10 rows at a time on the client. The partner Payouts Ledger groups the stage records it already receives into a per-trip summary (paid, remaining, latest UTR). It does not send new data. Verification: backend TypeScript and lint (0 errors), full suite (1,044 passed, 24 skipped), partner suite (166 passed), mocked browser tests (14 passing on desktop and mobile).

### 29 October 2026: traveller payment fixes

- **Double refunds.** Agency cancellation now moves the order out of `paid` with a single conditional update inside the transaction. A second, simultaneous cancel gets 409 before any refund row or gateway refund is created.
- **Late payments.** Event and agency-trip fulfilment accept an `expired` order with a positive amount only after the existing gateway proof: Cashfree reports it PAID for the exact amount, or a Razorpay signature or capture check passes. Events then rely on the existing ticket-capacity check under the ticket-type lock. Agency trips lock the trip row and re-count seats with the same helper that order creation and manual bookings now share. Expired free orders, and failed or cancelled orders, are still refused.
- **Event refunds.** New event tickets store the provider of the order that paid for them, so refunds use that gateway instead of the `razorpay` column default.
- **Payment history and My Tickets.** These are read-only. Status rules live in `payments/payment-order-status.ts`. My Tickets lists only paid community-event orders that are not already part of an EventBooking.
- **No change to:** stored rows, the schema, environment flags or Cashfree settings.
- **Verification:** backend TypeScript and lint (0 errors), full suite (1,064 passed, 24 skipped). The new `traveller_payment_scenarios.test.ts` covers the cancel race, late payments with and without seats left, the provider on new tickets, history statuses and My Tickets filtering.

### 29 October 2026: website checkout retry, return page and environment

- **Duplicate orders.** The website keeps the Cashfree order it created and reopens that same payment session on retry while the hold lasts. Cashfree accepts one successful payment per order, so a retry can't charge twice. Closing checkout calls the existing verify endpoint, which writes nothing unless Cashfree reports the order paid.
- **Environment.** `cashfreePgEnvironment()` in `integrations/cashfree/environment.ts` is the single source for the PG client and the `cashfree_env` returned by agency, tour and event orders. The website refuses to open checkout when the environment is missing instead of assuming sandbox.
- **Return page.** The fallback `return_url` is `/user/my-bookings`; the website redirects the old `/user/bookings` path with 301.
- **No change to:** stored rows, the schema, environment flags or Cashfree dashboard settings. Event and tour order responses gain an informational `expires_at`.
- **Verification:** backend TypeScript and lint (0 errors), full suite (1,064 passed, 24 skipped); website type check; mocked browser tests on desktop and mobile (`29-resumable-checkout.spec.ts`: close then resume reuses the session with one order, unknown environment never opens checkout, return URL redirect; plus the existing payment specs).

### 29 October 2026: login security fixes

- **Phone OTP bound to the number it was sent to.** `Msg91Service.verifyOtp` (request IDs from the client) now refuses a request ID with no server session. Before, it rebuilt a session from the phone the caller claimed, so a code sent to the attacker's own phone could verify the victim's number and log in as the victim. `verifyServerBoundOtp` handles request IDs the server stored itself (password reset and pending registration) and checks them against the phone they were stored for.
- **Guess caps that can't be reset.** Phone OTP guesses are counted under `msg91:attempts:<reqId>`, outside the session, so deleting or recreating the session doesn't reset the count. Email reset, email-login and registration codes allow 5 wrong guesses per account (`auth:otp_attempts:*`, 15 minutes); a new code resets the count.
- **No reuse of reset or email-login codes.** `verifyResetOtp` only accepts codes not yet marked verified. Before, one code could mint new reset tokens or email logins until it expired.
- **`POST /auth/phone/set-direct` needs an OTP.** It used to mark any phone as verified with no OTP and no rate limit; that phone then worked as a login identity. It now requires `reqId` and `code` for that phone, is rate-limited per account, and the OTP check sits inside `setUserPhoneDirect`.
- **Second "log out all devices" no longer locks the user out.** Revocation used both a revoked-at time and a session-version counter, and new tokens kept the version from login. After a second revoke-all, every later login was rejected. The time check alone covers this, so the counter check is removed.
- **Rate limits.** Account keys are normalised (lower-case email, E.164 phone), so `+91 98765 43210`, `09876543210` and `9876543210` share a bucket. With an account key, an account-wide bucket (3× the per-IP limit) is checked as well. `otp_verify`, `link_phone`, `phone_set_direct`, `register_phone_verify` and `register_email_verify` now fail closed if the limiter is unavailable.
- **Website, same day.**
  - `getSafeRedirect` (`src/lib/safeRedirect.js`) refuses control characters and resolves the path the way a browser does. Only a result on this site is accepted, so `/login?redirect=/%09/evil.com` and `/a/..//evil.com` fall back to the normal landing page.
  - A 401 no longer forces `/login` from every page. The session is still cleared, and only `ProtectedRoute` and `AppGuard` send signed-in-only pages to `/login`.
  - `checkAuth` logs out only on 401 or 403 from `/auth/me`. Network errors, timeouts, 429 and 5xx are retried three times. The token is kept, and the guards show a "Try again" screen instead of deleting it.
  - Verification: website type check; mocked browser tests on desktop and mobile (`30-login-session.spec.ts`, plus the existing login page and route guard specs: 69 passed). Three of the four redirect cases fail against the old `getSafeRedirect`.
- **Still open:** Google and Apple sign-in still store a `phone` sent in the request body as verified without an OTP. Closing that needs an OTP step in the website and app sign-in screens.
- **No change to:** stored rows, the schema or environment flags. Redis keys from the old session-version counter are no longer read and expire on their own.
- **Verification:** backend TypeScript and lint (0 errors), full suite (1,074 passed, 24 skipped). New tests cover: a client request ID with no session, the guess counter surviving session deletion, server-bound verification for the right phone only, reset-code reuse and the guess cap, the registration guess cap, set-direct without a valid OTP, a login after a second revoke-all, and shared rate-limit buckets across phone formats and IPs.
- **Google and Apple account pre-hijack, same day.**
  - Before: someone could register the victim's email with their own password or phone, leave it unverified, and wait. When the victim later used Google or Apple sign-in, the account was linked automatically and both people had access.
  - Google and Apple sign-in now refuse (409) to link to an account whose email was never verified if that account has a password, a verified phone or the other social login. The message asks the person to sign in the usual way. Guest accounts created by operator bookings have none of these, so they can still be claimed.
  - Resetting a password with a code sent to the account's email now marks that email verified, so a real owner can turn on Google or Apple sign-in. The reset token is tagged in Redis (`auth:reset_email_proof:<token>`, 15 minutes) only on the email-code path; SMS resets don't mark the email. If Redis is unavailable, the email simply stays unverified.
  - Google access tokens, which the website and partner sign-in send, are accepted only if Google names one of our client IDs: `GOOGLE_CLIENT_ID` plus `GOOGLE_ALLOWED_CLIENT_IDS`, comma-separated, defaulting to the four existing IDs. A missing or foreign audience is refused. Before, a token issued to any other Google app was accepted. Google's own `email_verified` flag is now required on this path too.
  - `POST /auth/profile/complete` accepts a new email only with an `email_token` from the email-code step. It consumes that proof once, sets `email_verified`, and refuses accounts whose profile is already complete. Before, it could save any email unverified and rewrite a completed account's email or password with no current password. No current screen calls it after sign-up.
  - Partner (`TOUR_OPERATOR`) sign-up now requires an email proof. The partner register form sends a code to the email and verifies it before creating the account.
  - Still open: the mobile app's older register screen, opened from a trip invite, still creates traveller accounts with an unverified email. Those accounts can no longer be used for a hijack, and the owner can take one back by resetting the password with an email code. The app should move that screen to the verified sign-up in its next release.
  - Verification: backend TypeScript and lint (0 errors), full suite (1,102 passed, 24 skipped). Tests cover password, verified-phone and guest squatters for Google and Apple; foreign, missing and unverified Google access tokens; email-code versus SMS reset; `/profile/complete` with no proof, a wrong proof and a completed profile; and partner sign-up with and without email proof. The partner type check and unit suite (166) pass, and a mocked browser test of the partner email-code sign-up passes on desktop and mobile. No stored rows, schema or migrations were changed.


### 29 October 2026: Redis public tour detail acceleration

Anonymous canonical tour-detail responses from both public trip API routes now use the existing Redis manager with a 30-second TTL, bounded cache I/O (75 ms per operation), miss coalescing and generation-based invalidation after successful domain mutations. Signed-in responses, community/private summaries, failures and 404s are never stored in this shared cache. A database gate rechecks publication and operable host status before serving a hit; tour/host update timestamps, UTC day and departure price, capacity, seats, dates and status participate in freshness validation. Unpublished or suspended sources cannot be served from a warm entry. Successful relevant API mutations rotate all aliases; late fills cannot repopulate an invalidated generation. Redis outages use the existing authoritative lookup; no booking/payment validation was moved to the cache.

Verification: 19 cache regressions cover hits, privacy, access gates, inventory/host edits, expiry, concurrent misses, corrupt entries, outages, bounded reads and successful/failed mutation invalidation. Full backend suite: 1,101 passed, 24 skipped. TypeScript passed; lint has zero errors (existing warnings remain). Local Redis PING returned PONG and a real public-detail cache key was observed. In a four-request API sample, the initial uncached request took 1,712 ms and warm requests took 297–325 ms. These are localhost response timings, not production browser Web Vitals. No deployment or shared database migration was performed.

### 29 October 2026: Admin package identity and departure date display

Admin tour cards now distinguish archived packages from completed departures, with case-insensitive package status filters and a separate archived count. The card mapper selects the next eligible departure and preserves its start/end dates and original tour ID. The website defaults the package directory to active packages, renders labeled calendar dates in UTC, and omits unsupported vehicle/invite-code fields. Distinct archived records remain available under Archived/All; no title-based merging or stored-data changes were made.

Partner draft autosaves now run in sequence and resolve the persisted tour ID from a ref before sending the next request. Publishing waits for the pending save chain; existing tour/departure edits continue using PATCH on their original IDs. Failed editor loads cannot submit a replacement package. Payout thumbnail failures no longer repeat the adjacent trip title; no settlement calculations, releases or stored records changed.

Verification: backend typecheck and lint passed; bounded-worker full suite passed with 1,107 tests and 24 skipped (the earlier high-concurrency run had failures). Partner typecheck and lint passed (existing warnings), with 168 unit tests passing, including queued-create identity and retry regressions. Admin cards passed mocked desktop/mobile browser tests for active/archive filtering and start/end dates.

### 29 October 2026: Show archived trip state in admin payouts

The settlement response now includes the canonical tour's normalized `tour_status`. Admin payout rows display an Archived trip badge independently of departure status and show the canonical trip ID. Agency soft deletion archives the package without deleting its departures, so an archived package may still have an OPEN departure; the UI now makes that distinction explicit. This label does not attribute the archive action to a particular actor because the stored package status alone cannot establish that. Finance history and all settlement/release calculations are unchanged.

Verification: a route regression covers a lowercase archived package with an open departure and confirms the original IDs and financial row remain intact. Mocked desktop/mobile browser checks verify the archived badge, open departure badge and canonical trip ID. Backend and website typechecks passed; backend lint has zero errors (existing warnings remain).
Full backend verification: 1,114 passed, 24 skipped; desktop/mobile payout status checks: 2 passed.

### 29 October 2026: Agency passenger manifest ownership bypass

Confirmed and fixed an authorization gap in `GET /agency/manifest/current`: supplying a tour/departure identifier replaced the tour query's business ownership OR conditions. A signed-in caller could therefore request another agency's departure manifest. The service now resolves the authenticated caller's business, enforces `BOOKING_VIEW`, and keeps an independent host constraint alongside the identifier selector. Business permission and target ownership are checked before reading any cached passenger data. The cache namespace advances to v4 so entries populated through the old query cannot be reused. Legacy leader-only records must have no conflicting host association. A tour ID now correctly includes that tour's departures, while a departure ID selects that departure.

The dedicated tour-manifest path now requires `BOOKING_VIEW` instead of its default tour-edit capability, preserving access for authorized booking staff. Operator booking history already checks business permission before its cache and scopes rows to the business; the traveler history endpoint scopes orders to the authenticated user's own ID. No public access, global-admin shortcut, stored-data migration, or external transmission was introduced. This finding establishes code-level exposure, not evidence of historical exploitation.

Verification: 37 focused tests passed, including seven new regressions covering anonymous callers, ordinary travelers, another agency with known tour/departure IDs, revoked permission, warm caches, ownership changes and authorized access. Typecheck passed; lint has zero errors (existing warnings remain).
Full backend suite after this fix: 1,134 passed, 24 skipped. Changes are local; no production deployment was performed.

## 30 October 2026: departure seat availability

Tour checkout validates supplied holds inside the departure row-lock transaction,
including ownership, expiration, seat count, capacity and prior booking use. New
holds serialize on that same departure lock. Availability derives the existing
`SOLD_OUT` state from confirmed inventory and reserved seats, with `CLOSED`,
`CANCELLED` and `COMPLETED` retaining administrative precedence. Public departure
lists include payment-protected holds as well as unexpired holds. Cleanup and
client releases cannot discard pending-payment inventory before gateway
reconciliation; resumable checkout also checks that the booking owns its seats.
No new status field or database migration is required for these changes.

## 30 October 2026: traveler OTP-only authentication

- Regular travelers use email or mobile OTP. `/auth/login` rejects traveler password authentication unless the submitted normalized email is exactly `TEST_TRAVELER_EMAIL` and matches the stored account email. Phone aliases do not receive the exception. Partner and admin password authentication retain their existing role-based access.
- `/auth/reset-password` also enforces the password policy before updating credentials or issuing a session. Legacy password-only traveler registration is refused; traveler OTP registration requires verified mobile ownership and name, date of birth, and gender. A supplied legacy password is not stored for OTP-created travelers.
- Email-first registration supports the original email `registration_token` plus a verified `phone_token` without a password. Both server-held proofs are validated and consumed atomically. Partner password signup remains separate.
- The website rejects partial session responses and explicit incomplete-profile/new-user OTP responses. Registration proof alone cannot become an authenticated session. Its test email configuration (`NEXT_PUBLIC_TEST_TRAVELER_EMAIL`) must match the backend setting.

## 30 October 2026: free-booking transaction failures

Free-booking confirmation now propagates hold-release, inventory-update, and ticket-write failures to the enclosing transaction. A failed database write cannot return a successful confirmation; the transaction rolls back instead. Regression tests cover each write failure.

## 30 October 2026: email verification status

Auth serialization now includes the explicit `email_verified` boolean used by the profile badge. A successful email OTP login persists verification for the exact proven user/email pair before returning a session or recovery response. Failed OTPs and failed verification writes cannot mark an address verified or issue a session. Phone-only verification does not verify email. No existing accounts are bulk-marked verified.

## 31 October 2026: booking-level boarding passes

A booking QR resolves through the booking check-in path and updates all traveler tickets for that confirmed booking. Individual ticket IDs and hashes still update only that ticket. Booking-level scans retain host/operator authorization and refuse unconfirmed bookings. Traveler-facing passes use one server-issued booking reference rather than exposing one QR per traveler.

## 31 October 2026: partner password lookup

Partner account lookup sends an explicit `partner_portal` hint. Password login is offered only when the existing backend password policy permits the stored role and the account has a password hash. The hint never grants a regular traveler password access; default traveler lookups remain OTP-based with the exact configured test-email exception. Password verification and partner authorization still occur on the backend; OTP and new-account registration remain available for accounts without passwords.

Shared login lookup also advertises password entry for stored admin roles with existing credentials, using the explicit `admin_password_login` response flag. An email that merely resembles the admin address does not grant this flag or admin access. Password and role verification remain server-enforced.

## Departure inventory synchronization — 2026-10-31

- Capacity edits, seat-hold changes and checkout/fulfillment use departure row locks. A failed lock or protected-hold inventory lookup fails closed; tests provide explicit transaction mocks instead of production fallbacks.
- A capacity reduction cannot fall below confirmed inventory plus valid/protected holds. Package defaults no longer overwrite existing departure capacity, and a departure edit no longer changes package price/capacity/duration.
- SOLD_OUT is derived from inventory; CLOSED/CANCELLED administrative states survive hold expiry and capacity increases. Existing pending-payment hold protection and gateway reconciliation remain in place.
- Inventory notifications run after commit, invalidate operator/manifest/public caches, contain public IDs only, and reuse Redis/WebSocket fanout. Clients refetch exact departure snapshots and refresh after reconnect/focus or periodically. Notification delivery failure does not roll back or misreport a paid booking.
- Canonical manifests bypass cached passengers and propagate booking-query failures. Selected-departure links use the authorized manifest filter; quantities count travelers rather than booking rows. No production data repair or schema migration is included.
- Real PostgreSQL contention tests are opt-in via INVENTORY_TEST_DATABASE_URL, restricted to localhost and a generated disposable schema. They never use DATABASE_URL or DIRECT_URL from the project environment.

### 2026-11-01 — Saved bank branch and explicit finance reveal

Bank review receipts optionally bind the provider-returned IFSC branch; reviewed saves persist it in nullable `host_bank_accounts.branch_name`. Client branch values are ignored. Legacy rows remain NULL and list reads use only the database, without Cashfree calls or guessed backfills. Account edits clear branch metadata until server verification supplies it again. Migration `20261101000000_bank_branch_name` is additive and was applied to the configured shared Supabase database on 2026-11-01 after explicit user approval. Existing rows were preserved; no provider backfill was run.

List/profile/dashboard serializers continue masking full account numbers. A dedicated POST reveal action requires authenticated `FINANCE_MANAGE`, scopes the account to the requested business and excludes deleted records. Responses use `Cache-Control: no-store, private`; the route is rate-limited with fail-closed security buckets and logs only actor/business/account IDs. Partner UI fetches the number on demand, keeps it only in component memory, and hides it after 30 seconds, window blur, tab hiding or business change. No payment, payout, automatic settlement or verification credentials were changed.

### 2026-11-01 — MSG91-only bank removal OTP

Removed the deprecated Twilio runtime service, configuration keys and auth fallback. Phone identity normalization, phone-link verification and phone-login code verification now use MSG91 exclusively. Bank removal stores the MSG91 request ID bound to actor/account/normalized registered destination and awaits provider verification before deletion. Delivery failures propagate to the UI; no SMS failure becomes a success response. Challenges are stored only after successful dispatch, expire after ten minutes, allow at most five verification attempts and are consumed once. Email challenge codes are hashed in memory; codes and full destinations are no longer logged by the bank OTP service. Security-email delivery errors also fail closed. Send/verify endpoints are rate limited and requesting a deletion OTP checks the account belongs to the authorized business first.

The bank-specific challenge store remains process-local: a server restart or requests reaching another process require a new challenge. This limitation fails closed and does not bypass verification. No live account removal was performed.

The partner add-bank form now asks for account number and IFSC once, without a duplicate account-number confirmation field. Saving still requires explicit review and a valid server-signed receipt bound to the submitted account number and IFSC. Altered account details invalidate the proof; removing duplicate entry does not grant client-side verification.

A single real MSG91 SMS delivery test to the verified registered mobile was accepted by the provider and confirmed received by the user. No OTP value was requested or logged and no bank account was removed during the live test. Bank removal dialog success handling now closes only after the deletion API completes; a pending-state guard no longer prevents closing after success.

The partner deletion request sends the OTP only in its JSON body, removing the redundant URL query parameter so security codes do not enter access-log URLs.

Mobile checkout recovery returns the provider order ID only through the existing authenticated, owner-scoped booking recovery route. Native Cashfree callbacks request backend verification and do not authorize fulfillment.

### Partner onboarding contact OTP preflight (2026-11-02)

Authenticated `/auth/operator/contact-otp/send` checks the entered email and mobile against other users and business profiles before calling email/MSG91 delivery. The authenticated applicant is excluded; email comparisons ignore case, and phone comparisons include E.164 and legacy Indian storage forms. Invalid country-specific numbers fail validation. Contact verification rechecks conflicts, and the mobile binding path retains its existing transactional uniqueness check. Public traveler login OTP behavior is unchanged. Regression coverage: `tests/operator_contact_availability.test.ts`.

### Partner password eligibility from persisted ownership (2026-11-02)

Password login and reset recognize a server-loaded host profile for partner owners whose original user role remains USER (for example after traveler-to-partner onboarding). Identifier lookup and reset load this relation from the database; a portal hint alone cannot grant password eligibility. Regular traveler accounts remain OTP-only except for the exact configured test email. Reset token validity, OTP proof and existing business approval gates remain required and unchanged.

### Password reset request isolation (2026-11-02)

Password reset retains three attempts per IP/reset-session pair in five minutes plus the account-wide limiter, with reset tokens hashed in limiter keys. An overall security-sensitive IP bucket caps requests at twenty per five minutes, including malformed bodies. This prevents earlier failed resets for a different session from exhausting a fresh session's three-attempt budget while preserving abuse protection. The partner form prevents concurrent submissions and respects Retry-After on HTTP 429.
