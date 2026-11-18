-- AlterTable
ALTER TABLE "host_profiles" ADD COLUMN "commission_rate_override" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "payment_orders" ADD COLUMN "payment_provider" TEXT,
ADD COLUMN "provider_payment_id" TEXT,
ADD COLUMN "paid_at" TIMESTAMP(3),
ADD COLUMN "commission_rate" DOUBLE PRECISION,
ADD COLUMN "commission_amount" DOUBLE PRECISION,
ADD COLUMN "net_amount" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN "payment_provider" TEXT,
ADD COLUMN "paid_at" TIMESTAMP(3),
ADD COLUMN "commission_rate" DOUBLE PRECISION,
ADD COLUMN "commission_amount_paise" BIGINT,
ADD COLUMN "net_amount_paise" BIGINT;

-- Carry over per-agency overrides. draft_data is partner-writable, so the value is taken
-- from the latest admin audit entry ("Set custom commission rate to X% for ...") instead.
UPDATE "host_profiles" AS hp
SET "commission_rate_override" = LEAST(100, GREATEST(0, latest.rate))
FROM (
    SELECT DISTINCT ON ("target_id")
        "target_id",
        substring("details" from 'to ([0-9]+(?:\.[0-9]+)?)%')::DOUBLE PRECISION AS rate
    FROM "admin_audit_logs"
    WHERE "action" = 'UPDATE_AGENCY_COMMISSION'
      AND "target_type" = 'AGENCY'
      AND "details" ~ 'to [0-9]+(\.[0-9]+)?%'
    ORDER BY "target_id", "created_at" DESC
) AS latest
WHERE hp."host_id" = latest."target_id";
