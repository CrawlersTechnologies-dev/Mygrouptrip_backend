-- Apply only after the reviewed two-stage payout ledger migration.
CREATE TABLE "payout_recovery_attempts" (
  "transfer_id" TEXT PRIMARY KEY,
  "stage_id" TEXT NOT NULL,
  "environment" TEXT NOT NULL,
  "cf_transfer_id" TEXT NOT NULL,
  "amount_paise" BIGINT NOT NULL CHECK ("amount_paise" >= 0),
  "status" TEXT NOT NULL,
  "provider_code" TEXT NOT NULL,
  "dispatched_at" TIMESTAMP(3) NOT NULL,
  "recovered_by" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "payout_recovery_attempts_stage_id_idx" ON "payout_recovery_attempts"("stage_id");
ALTER TABLE "payout_recovery_attempts" ADD CONSTRAINT "payout_recovery_attempts_stage_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "departure_payout_stages"("stage_id") ON DELETE RESTRICT ON UPDATE CASCADE;
