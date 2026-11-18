# Backend Conventions (STRICTLY FOLLOW)

These rules are mandatory for every change to this backend, for every contributor
and every AI/agent. Read this file before editing any backend code.

## 1. Role & status names — single source of truth

All role/status names live in **one shared module**: `src/utils/roles.ts`.

- Canonical values are **ALWAYS UPPERCASE** (`ADMIN`, `APPROVED`, `PUBLISHED`).
- Stored data may be any case (legacy rows are lowercase like `'approved'`,
  `'user'`). **Never trust stored casing.**
- **Never hardcode a role/status string literal in service/route/controller code.**
  Reuse the constants and helpers from `src/utils/roles.ts`.

Comparisons are **ALWAYS case-insensitive** — use the helpers, never raw `===`:

| Use case | Helper |
| --- | --- |
| user is admin | `isAdminRole(role)` |
| user is host | `isHostRole(role)` |
| host can operate | `isOperableHostStatus(hostProfile.status)` (APPROVED/VERIFIED) |
| host is locked | `isLockedHostStatus(hostProfile.status)` (SUSPENDED/REJECTED) |
| account blocked | `isBlockedAccountStatus(accountStatus)` (SUSPENDED/BANNED) |
| normalize | `normalizeRole(value)` (trim + uppercase) |
| Prisma `status: { in: [...] }` filters for hosts | `operableHostStatusFilter()` (`roles.ts`) — `in` is case-sensitive and misses legacy lowercase like `'approved'` |

Examples — correct:
```ts
import { isAdminRole, isOperableHostStatus, operableHostStatusFilter } from '../utils/roles.js';

if (isAdminRole(user.role)) { ... }
if (!isOperableHostStatus(profile.status)) throw httpError(403, '...');
prisma.tour.findMany({ where: { host: operableHostStatusFilter() } });
prisma.hostProfile.findFirst({ where: { ...operableHostStatusFilter() } });
```

Invalid (never write these again):
```ts
user.role === 'admin'
String(user.role).toLowerCase() === 'ADMIN'
profile.status === 'approved'
model.status === 'VERIFIED'
host: { status: 'approved' }        // use { in: [...OPERABLE_HOST_STATUSES] }
```

Do not redefine local copies of role lists (e.g. business roles, member statuses)
— import `BUSINESS_ROLES`, `MEMBER_STATUSES`, `isBusinessRole`, `isMemberStatus`
from `src/utils/roles.ts`.

## 2. Fail closed — never swallow real failures

- OTP / verification email delivery: if email is configured and sending throws,
  **surface the failure to the UI** (throw `httpError(502, ...)` or return an
  error result). Never return "code sent / success" when nothing was delivered.
  Only the **test sandbox** (`NODE_ENV === 'test'`) may fall back to logging the
  OTP to the server log.
- Uploads / media: never persist raw, unsanitized payloads. Re-encode images via
  `sanitizeImageUpload` (`src/utils/media.ts`), sniff video containers with
  `assertVideoContainer`. When object storage is configured and the upload fails,
  fail the request (502) — do not silently store the original.
- Payment/webhook verification (Razorpay) is required in **all** environments;
  never skip signature checks outside production.
- Ownership checks (trip / event / host / business entity) are required before
  read-or-write of another user's data. Reuse `src/utils/tripAccess.ts`
  (`assertApprovedTripAccess` / `verifyMember` equivalent).
- Never store JWT/session tokens in plaintext. Hash with
  `hashSessionToken` / match via `sessionTokenMatchVariants`
  (`src/utils/sessionToken.ts`).

## 3. Errors are user-visible

The API returns errors as `{ detail: string }` (see `app.ts` error handler). Every
`httpError` message must be human-readable and safe to display in the UI:

- Include an actionable message (what to do next: "Please try again", "Contact
  support").
- Do **not** leak secrets, tokens, or internal stack details in `detail`.
- Do not silently return success on failure — the UI relies on the error to tell
  the user something went wrong.

## 4. Security baseline (from security-review-2026-09-22)

- No hardcoded secrets; required secrets come from env (`env.ts`) and are missing-config-fatal where required (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, Razorpay keys/secrets).
- Rate limits on auth/OTP/analytics endpoints (per-account + per-IP) — `rateLimit()` from `src/utils/rateLimit.ts`.
- `TRUSTED_PROXIES` must be set in production, or shared rate-limit buckets degrade.
- CSRF: mutating requests are rejected when `Origin` is not in the allowlist; the auth cookie is `SameSite`-controlled via `AUTH_COOKIE_SAME_SITE`.
- Hosts may publish/operate only when `isOperableHostStatus` (admin-approved/verified); this gate applies to tours, seat-holds, bookings, trip creation, and payouts.
- Business-team roles/statuses are runtime-whitelisted (`BUSINESS_ROLES`, `MEMBER_STATUSES`); unknown stored roles resolve to no access.
- KYC submissions move to `submitted`; a user can never self-grant `approved`/`verified`, and `suspended`/`rejected` are terminal for the user.

## 5. Tooling & verification

- Typecheck: `npx tsc -p tsconfig.json --noEmit`
- Lint: `npm run lint`
- Tests: `npm test` (Vitest). Regression contract in `tests/` reflects the
  fail-closed rules above — update tests only when they pinned insecure behavior.
- Never regress the full suite: after any change run the three commands above.

## 6. Docs to keep in sync

- `docs/security-review-2026-09-22.md` — authoritative security findings; keep it
  current when behavior changes.