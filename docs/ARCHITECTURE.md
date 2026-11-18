# MyGroupTrip Canonical Architecture & Technical Specification

> **System Version**: 2.0.0 (Travel Agency Marketplace Release)  
> **Release Priority**: Travel Agency Commercial Group Trip & Departure Marketplace  
> **Classification Note**: Event Host & Single-Day Event Marketplace functionality is explicitly designated as **`[FUTURE / OUT OF CURRENT RELEASE SCOPE]`**. Genuinely shared infrastructure (`HostProfile`, `HostBankAccount`, `BankService`, `Payout`) is reused with strict discriminator boundaries.

---

## 1. Executive System Overview & Core Roles

MyGroupTrip operates on a unified identity and role-based access architecture with four primary actor classifications:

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

### Actor Classifications & Boundaries

| Actor Role | Data Entity & Discriminator | Permissions & Capabilities | Release Status |
| :--- | :--- | :--- | :--- |
| **Traveler (User)** | `User` (`role: 'user'`) | • Browse public agency departures<br>• Request seats & place 10-min concurrency holds<br>• Complete Razorpay payments<br>• Automated cancellations & tiered refunds<br>• Chat with agency organizers | 🟢 **Active Core** |
| **Tour Operator** | `HostProfile` (`professional_type = 'TOUR_OPERATOR'`) | • Multi-step brand onboarding & KYC<br>• Manage up to 3 bank accounts with Penny Drop verification<br>• Set primary verified payout account<br>• Publish multi-day group trips (`creator_type = 'PROFESSIONAL'`)<br>• Monitor booking rosters & real-time inventory<br>• Finalize trip completion & receive settled payouts | 🟢 **Active Core** |
| **Platform Admin** | `User` (`role: 'admin'`) | • Verify & approve agency KYC applications (`/api/admin/agencies`)<br>• Configure global commission rate (`agency_trip_commission_percentage`)<br>• Audit financial ledgers & payout disbursements | 🟢 **Active Core** |
| **Event Host** | `HostProfile` (`professional_type = null`, `host_type = 'individual'`) | • Profile browsing | 🟡 **Future Scope** |

---

## 2. End-to-End Travel Agency Operational Lifecycle

```
[Onboarding & KYC] ──► [Bank Verification] ──► [Trip Creation] ──► [Seat Hold] ──► [Payment]
        │                                                                               │
        ▼                                                                               ▼
[Payout Eligibility] ◄── [Clearance Worker] ◄── [Settlement Finalizer] ◄── [Trip Complete] ◄── [Booking]
```

### Step 1: Agency Onboarding & KYC Submission
1. Agency fills profile details (`PUT /api/agency/draft`) specifying brand name, phone, bio, operating city, and tax details (PAN number, GSTIN).
2. Media documents (PAN card, GST certificate, business proof, agency photos) are uploaded to Cloudflare R2 / S3 object storage via `uploadMediaIfDataUrl`.
3. Agency submits application (`POST /api/agency/submit`).
4. `HostProfile.status` transitions: `draft` `submitted`.
5. Superadmin reviews via `POST /api/admin/agencies/:agencyId/review` to mark `approved`.

### Step 2: Bank Account Lifecycle & Razorpay Penny Drop
1. Agency manages bank accounts via dedicated `/api/agency/bank-account*` endpoints:
   - `GET /api/agency/bank-accounts`: List all active accounts.
   - `POST /api/agency/bank-account/add`: Add new bank account (Strictly enforces max 3 accounts).
   - `PUT /api/agency/bank-account/:account_id`: Update existing details.
   - `DELETE /api/agency/bank-account/:account_id`: Soft-delete account.
2. Agency triggers **Penny Drop Verification** (`POST /api/agency/bank-account/:account_id/verify`).
   - Invokes `PaymentsService.validateBankAccount` via Razorpay Fund Account Validation.
   - On success: updates `HostBankAccount.verification_status = 'verified'` and records `verified_at`.
3. Agency designates **Primary Payout Account** (`POST /api/agency/bank-account/:account_id/set-primary`).
   - Hard constraint: Only `verified` accounts can be primary.
   - Atomic transaction unsets prior primary and activates target account.

### Step 3: Departure Creation & Inventory Setup
1. Approved agency creates commercial departure (`POST /api/trips`).
2. Backend automatically validates agency status, tagging the trip with:
   - `creator_type: 'PROFESSIONAL'`
   - `professional_type: 'TOUR_OPERATOR'`
   - `host_profile_id: hostProfile.host_id`
3. Sets capacity (`max_members`), unit price (`price_per_person`), itinerary, inclusions/exclusions, and vehicle configuration.

### Step 4: Concurrency Seat Holds & Gateway Orders
1. Traveler requests seats via `POST /api/agency/trips/:tripId/create-order`.
2. Concurrency-Safe Atomic Check:
   - Row-level lock: `SELECT "trip_id" FROM "trips" WHERE "trip_id" = $1 FOR UPDATE`.
   - Calculates available capacity: `max_members - confirmed_seats - active_holds`.
   - Rejects request if `seatsRequested > availableSeats`.
3. Creates a 10-minute hold in `payment_orders`:
   - `reservation_status: 'reserved'`
   - `expires_at: now + 10m`
4. Creates Razorpay Gateway Order in INR.
5. Broadcasts real-time inventory snapshot via Redis PubSub WebSocket (`TRIP_INVENTORY_UPDATED`).

### Step 5: Idempotent Payment Verification & Booking Confirmation
1. Traveler submits payment signature to `POST /api/agency/trips/:tripId/verify-payment`.
2. Idempotent signature verification (`PaymentsService.verifySignature`).
3. Atomic Prisma transaction:
   - Updates `payment_orders`: `status = 'paid'`, `reservation_status = 'confirmed'`, `expires_at = null`.
   - Records `payment_transactions` gateway audit record.
   - Upserts traveler into `trip_members` (`role: 'member'`, `status: 'active'`, `request_status: 'approved'`).
4. Broadcasts WebSocket events: `BOOKING_CONFIRMED` and `TRIP_INVENTORY_UPDATED`.

### Step 6: Automated Cancellation & Refund Engine
1. Traveler requests cancellation via `POST /api/agency/bookings/:orderId/cancel`.
2. Automated 3-Tier Policy Calculation:
   - **> 7 Days before departure**: 100% Refund.
   - **3 to 7 Days before departure**: 50% Partial Refund.
   - **< 3 Days before departure / Departed**: 0% (Non-refundable).
3. Atomic Cancellation Execution:
   - `payment_orders.status = 'refunded'` (or `'failed'` if 0% refund).
   - `payment_orders.reservation_status = 'released'` (instantly frees up seat capacity).
   - Creates `refunds` entry.
   - Cleans up `trip_members` record if no other active paid orders exist for traveler.
4. Broadcasts `BOOKING_CANCELLED` and `TRIP_INVENTORY_UPDATED`.

### Step 7: Departure Completion & Settlement Finalization
1. When departure finishes, agency or admin calls `POST /api/trips/:tripId/complete`.
2. `tripLifecycle.service.ts` updates `Trip.status = 'completed'` and immediately triggers `AgencySettlementFinalizerService.finalizeTripSettlementAndCreatePayout(tripId)`.
3. Financial Calculation:
   $$\text{Gross Sales} = \sum(\text{paid confirmed orders})$$
   $$\text{Refunds Total} = \sum(\text{processed refunds})$$
   $$\text{Platform Commission} = \text{Gross Sales} \times \text{Commission Rate (Default: 5\%) }$$
   $$\text{Net Agency Earnings} = \text{Gross Sales} - \text{Platform Commission} - \text{Refunds Total}$$
4. Creates an idempotent, immutable `Payout` record:
   - `source_type: 'AGENCY_TRIP'`
   - `source_id: trip_id`
   - `gross_amount`: Integer BigInt paise (e.g. ₹50,000.00 = `5000000n`)
   - `commission_amount`: Integer BigInt paise
   - `net_payout_amount`: Integer BigInt paise
   - `status: 'pending'`
   - `bank_account_id`: Primary verified bank account ID

### Step 8: Payout Clearance & Eligibility Promotion
1. Background Clearance Worker (`PayoutClearanceService.evaluatePayoutClearance(24)`):
   - Executed hourly via `payoutClearanceWorker.ts`.
2. Verification Guards:
   - Checks that 24 hours have elapsed since payout creation (`now - created_at >= 24h`).
   - Verifies the agency has an active, **verified primary bank account** in `host_bank_accounts`.
3. Promotion:
   - Updates `Payout.status`: `'pending'` `'eligible'`.
   - Links verified `bank_account_id` for automated or manual batch disbursement (Razorpay X / NEFT).

---

## 3. Database Schema & Relationship Mapping

```
                      ┌───────────────────┐
                      │       users       │
                      └─────────┬─────────┘
                                │ 1:1
                                ▼
                      ┌───────────────────┐
                      │   host_profiles   │
                      └────┬────┬────┬────┘
                           │    │    │
            1:1            │    │    │ 1:N
       ┌───────────────────┘    │    └───────────────────────┐
       ▼                        ▼ 1:N                        ▼
┌─────────────┐       ┌───────────────────┐       ┌─────────────────────┐
│  host_kyc   │       │host_bank_accounts │       │       payouts       │
└─────────────┘       └───────────────────┘       └─────────────────────┘
                                │ 1:1
                                ▼
                      ┌───────────────────┐
                      │       trips       │
                      └────┬────┬────┬────┘
                           │    │    │
            1:N            │    │    │ 1:N
       ┌───────────────────┘    │    └───────────────────────┐
       ▼                        ▼ 1:N                        ▼
┌─────────────┐       ┌───────────────────┐       ┌─────────────────────┐
│trip_members │       │  payment_orders   │       │       refunds       │
└─────────────┘       └─────────┬─────────┘       └─────────────────────┘
                                │ 1:1
                                ▼
                      ┌───────────────────┐
                      │payment_transact.  │
                      └───────────────────┘
```

---

## 4. API Surface Matrix

### Travel Agency APIs (`/api/agency/*`)

| Method | Route | Description | Auth Guard |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/agency/me` | Current user's agency profile & status | `authGuard` |
| `PUT` | `/api/agency/draft` | Save onboarding draft (Steps 1, 2, 3) | `authGuard` |
| `POST` | `/api/agency/submit` | Submit onboarding application for admin review | `authGuard` |
| `GET` | `/api/agency/public/:agency_id` | Public agency storefront profile & trips | `optionalAuth` |
| `GET` | `/api/agency/dashboard` | Organizer dashboard metrics (Trips, Bookings, Revenue) | `authGuard` |
| `GET` | `/api/agency/trips` | Fast indexed query for agency departures | `authGuard` |
| `GET` | `/api/agency/bank-accounts` | List agency's bank accounts | `authGuard` |
| `POST` | `/api/agency/bank-account/add` | Add new bank account (Max 3) | `authGuard` |
| `PUT` | `/api/agency/bank-account/:id` | Update bank account | `authGuard` |
| `POST` | `/api/agency/bank-account/:id/verify` | Trigger Razorpay Penny Drop verification | `authGuard` |
| `POST` | `/api/agency/bank-account/:id/set-primary` | Set verified account as primary payout method | `authGuard` |
| `DELETE` | `/api/agency/bank-account/:id` | Soft-delete bank account | `authGuard` |
| `POST` | `/api/agency/trips/:tripId/create-order` | Concurrency seat hold & Razorpay order creation | `authGuard` |
| `POST` | `/api/agency/trips/:tripId/verify-payment` | Verify HMAC payment signature & confirm booking | `authGuard` |
| `GET` | `/api/agency/bookings/my` | Traveler's agency bookings roster | `authGuard` |
| `GET` | `/api/agency/bookings/:orderId/refund-preview` | Preview cancellation refund amount based on policy | `authGuard` |
| `POST` | `/api/agency/bookings/:orderId/cancel` | Cancel booking & execute automated refund | `authGuard` |
| `GET` | `/api/agency/settlements/summary` | Real-time financial ledger & settlement breakdown | `authGuard` |
| `GET` | `/api/agency/conversations` | List customer-agency chat inquiries | `authGuard` |
| `POST` | `/api/agency/conversations` | Start or retrieve trip conversation | `authGuard` |
| `POST` | `/api/agency/conversations/:id/messages` | Send inquiry message | `authGuard` |

---

## 5. Architectural Quality Attributes & Guarantees

1. **Zero Double-Booking Guarantee**: Row-level locking with PostgreSQL `FOR UPDATE` eliminates concurrency race conditions during simultaneous traveler checkouts.
2. **Integer Monetary Precision**: All ledger entries in `payouts` and `payment_orders` use integer BigInt paise (`amount * 100`) to completely prevent floating-point rounding errors.
3. **Idempotent Operations**: Payment confirmations and payout generation are protected with idempotency keys (`payout_settle_AGENCY_TRIP_${tripId}`).
4. **Clean Scope Isolation**: Agency metrics, bookings, and reviews are 100% decoupled from legacy event tables.
