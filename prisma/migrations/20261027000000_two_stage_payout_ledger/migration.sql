-- AlterTable
ALTER TABLE "host_bank_accounts" ADD COLUMN     "verification_fingerprint" TEXT,
ADD COLUMN     "verification_provider_ref" TEXT,
ADD COLUMN     "verified_environment" TEXT;

-- AlterTable
ALTER TABLE "departures" ADD COLUMN     "completed_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "payment_environment" TEXT,
ADD COLUMN     "refunded_amount_paise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "settlement_route" TEXT;

-- AlterTable
ALTER TABLE "departure_evidence" ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "departure_evidence_assets" (
    "asset_id" TEXT NOT NULL,
    "departure_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "uploaded_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "departure_evidence_assets_pkey" PRIMARY KEY ("asset_id")
);

-- CreateTable
CREATE TABLE "departure_payout_plans" (
    "plan_id" TEXT NOT NULL,
    "departure_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "bank_account_id" TEXT NOT NULL,
    "recipient_fingerprint" TEXT NOT NULL,
    "before_percent" INTEGER NOT NULL,
    "policy_revision" INTEGER NOT NULL,
    "gross_paise" BIGINT NOT NULL,
    "commission_paise" BIGINT NOT NULL,
    "net_paise" BIGINT NOT NULL,
    "snapshot_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "departure_payout_plans_pkey" PRIMARY KEY ("plan_id")
);

-- CreateTable
CREATE TABLE "departure_payout_stages" (
    "stage_id" TEXT NOT NULL,
    "plan_id" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "transfer_id" TEXT NOT NULL,
    "cf_transfer_id" TEXT,
    "utr" TEXT,
    "snapshot_hash" TEXT NOT NULL DEFAULT '',
    "approved_snapshot" TEXT,
    "approved_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "clearance_at" TIMESTAMP(3),
    "dispatched_at" TIMESTAMP(3),
    "processed_at" TIMESTAMP(3),
    "provider_updated_at" TIMESTAMP(3),
    "hold_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "departure_payout_stages_pkey" PRIMARY KEY ("stage_id")
);

-- CreateTable
CREATE TABLE "payout_daily_budgets" (
    "budget_key" TEXT NOT NULL,
    "reserved_paise" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payout_daily_budgets_pkey" PRIMARY KEY ("budget_key")
);

-- CreateTable
CREATE TABLE "payout_webhook_receipts" (
    "receipt_id" TEXT NOT NULL,
    "transfer_id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_webhook_receipts_pkey" PRIMARY KEY ("receipt_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "departure_evidence_assets_storage_key_key" ON "departure_evidence_assets"("storage_key");

-- CreateIndex
CREATE INDEX "departure_evidence_assets_host_id_departure_id_idx" ON "departure_evidence_assets"("host_id", "departure_id");

-- CreateIndex
CREATE UNIQUE INDEX "departure_payout_plans_departure_id_key" ON "departure_payout_plans"("departure_id");

-- CreateIndex
CREATE INDEX "departure_payout_plans_host_id_idx" ON "departure_payout_plans"("host_id");

-- CreateIndex
CREATE UNIQUE INDEX "departure_payout_stages_transfer_id_key" ON "departure_payout_stages"("transfer_id");

-- CreateIndex
CREATE UNIQUE INDEX "departure_payout_stages_cf_transfer_id_key" ON "departure_payout_stages"("cf_transfer_id");

-- CreateIndex
CREATE INDEX "departure_payout_stages_status_idx" ON "departure_payout_stages"("status");

-- CreateIndex
CREATE UNIQUE INDEX "departure_payout_stages_plan_id_stage_key" ON "departure_payout_stages"("plan_id", "stage");

-- CreateIndex
CREATE INDEX "payout_webhook_receipts_transfer_id_idx" ON "payout_webhook_receipts"("transfer_id");

-- AddForeignKey
ALTER TABLE "departure_payout_stages" ADD CONSTRAINT "departure_payout_stages_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "departure_payout_plans"("plan_id") ON DELETE RESTRICT ON UPDATE CASCADE;


ALTER TABLE departure_payout_plans ADD CONSTRAINT payout_plan_money_nonnegative CHECK (gross_paise >= 0 AND commission_paise >= 0 AND net_paise >= 0 AND net_paise + commission_paise <= gross_paise);
ALTER TABLE departure_payout_plans ADD CONSTRAINT payout_plan_percent_valid CHECK (before_percent BETWEEN 0 AND 100);
ALTER TABLE departure_payout_stages ADD CONSTRAINT payout_stage_money_nonnegative CHECK (amount_paise >= 0);
ALTER TABLE payout_daily_budgets ADD CONSTRAINT payout_budget_nonnegative CHECK (reserved_paise >= 0);
