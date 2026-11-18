# Departure inventory synchronization

Inventory belongs to a departure, not its parent tour. Capacity must cover `booked_seats + valid/protected holds`. `SOLD_OUT` is derived; administrative `CLOSED`, `CANCELLED` and `COMPLETED` states take precedence.

## Corrections

- `seat-inventory.ts`: shared derivation, scoped protected holds, consistent snapshot and batch overlays; database lookup failures propagate.
- `departures.service.ts`: transactional capacity/date/status edits and deletion guards. Existing package defaults are independent of scheduled batches. Date pairs validate against unchanged values too.
- `seat-hold.service.ts`, `tour-booking.service.ts`: mandatory locks, protected manual-booking inventory and post-commit refresh notifications for checkout/fulfillment/hold release/expiry/cancellation. Existing gateway verification, protected pending orders, pricing and commission calculations are retained.
- `inventory-notifications.ts`: invalidates operator, public and roster caches after commit. `TRIP_INVENTORY_UPDATED` retains `tripId/trip_id` and `departureId/departure_id` and adds a shared `event_id` and `refresh_required`. These frames are invalidation hints, not ordered inventory revisions. Clients query the existing HTTP endpoints; no passenger data is broadcast. Existing Redis fanout delivers one aggregate frame; the departure-room copy suppresses aggregate duplication.
- `tours.service.ts`, public discovery/detail cache: read live departure rows and holds rather than cached availability. Operator reads batch holds to avoid a query per departure.
- Canonical passenger manifests bypass cached passengers, propagate database errors, and total seat quantities. Separate bookings for the same traveler are retained.
- Traveler screens match exact departure IDs, coalesce refreshes, discard superseded requests and refresh on reconnect, focus and 15-second fallback polling. Pending checkout can resume its own backend-confirmed hold when discovery is full; administrative closure still blocks booking.
- Partner trip/departure cards and manifest refresh through authorized HTTP APIs after public inventory notifications. Departure links retain the selected departure filter. Cards show labelled booked/held/available counts.

No schema migration or production-data repair is included. Public and private endpoint contracts are reused; no parallel booking system is added. Deploy backend changes before the website and partner bundle. Existing consumers remain protected by backend inventory checks.

## Read-only reconciliation

`npx tsx scripts/audit-departure-inventory.ts <departure_id>` runs in a read-only repeatable-read transaction, reports the stored booked counter versus committed booking-item quantities, holds and capacity, and exits with code 2 on discrepancies. It prints no passenger details and makes no repairs. Review any mismatch before authorizing a targeted data correction.

## Validation

Run `npx tsc -p tsconfig.json --noEmit`, `npm run lint` and `npm test` in the backend, plus website/partner lint and production builds. Existing payment idempotency and last-seat contention tests remain in the full suite.

For actual PostgreSQL contention, provide **a disposable local PostgreSQL URL**:

```
INVENTORY_TEST_DATABASE_URL=postgresql://...@127.0.0.1:5432/inventory_test npx vitest run tests/departure_inventory_postgres.test.ts
```

The opt-in test rejects remote hosts, creates a random isolated schema, pushes the checked-in Prisma schema only there, exercises actual hold/hold and capacity/hold races, then drops only that schema. It never uses the project's DATABASE_URL/DIRECT_URL. Without this explicit local URL, these tests are skipped. Multi-instance Redis delivery still requires verification in an integration environment; local adapter routing and versioned envelopes have regression coverage.

### Verification results for this change

- Backend: TypeScript and lint pass (existing lint warnings remain); full Vitest suite **1,186 passed, 43 skipped**. Three skipped cases are the opt-in real PostgreSQL tests; the other skips predate this change.
- Partner: TypeScript, lint and production build pass; **168 tests passed**.
- Traveler website: TypeScript/lint and production build pass; booking/inventory/price/payment/boarding logic checks **12 passed**; desktop Chrome and mobile Chrome browser checks **12 passed**.
- Browser coverage includes exact-departure updates, sold-out/closed states, focus refresh, resuming owned holds while full, blocking administrative closure, the 1+2=3 confirmed seat total, reload/account scoping and one QR for 1/2/6 travelers.
- No shared-database reconciliation/repair, migration, live payment or deployment was performed. Actual PostgreSQL contention and multi-instance Redis propagation require the isolated integration environment described above.
