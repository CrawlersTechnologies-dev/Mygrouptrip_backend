# Cashfree integrations

All new payments use Cashfree Payment Gateway. Bank and identity verification use Cashfree Secure ID with separate credentials. Payouts belong in `payouts/` and remain disabled until the implementation plan R5 gates are met.

- `pg/client.ts`: orders, authoritative payment reads, signatures and refunds.
- `secure-id/client.ts`: bank validation; PAN, GSTIN and consent-based Aadhaar adapters follow R4.
- `payouts/`: dedicated transfer integration boundary, pending R5 implementation.
- `../../legacy/razorpay/client.ts`: historical Razorpay reconciliation/refunds only; never a new-checkout fallback.

The old `modules/payments/providers` import paths re-export these clients for compatibility. Secure ID never uses PG or Razorpay credentials. Provider failures never produce simulated verified records.
