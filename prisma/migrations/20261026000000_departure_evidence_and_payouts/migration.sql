-- CreateTable
CREATE TABLE "departure_evidence" (
    "evidence_id" TEXT NOT NULL,
    "departure_id" TEXT NOT NULL,
    "host_id" TEXT NOT NULL,
    "photos" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "manifest_url" TEXT,
    "notes" TEXT NOT NULL DEFAULT '',
    "submitted_by" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewed_by" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "departure_evidence_pkey" PRIMARY KEY ("evidence_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "departure_evidence_departure_id_key" ON "departure_evidence"("departure_id");

-- CreateIndex
CREATE INDEX "departure_evidence_host_id_idx" ON "departure_evidence"("host_id");

-- CreateIndex
CREATE INDEX "departure_evidence_status_idx" ON "departure_evidence"("status");

-- AddForeignKey
ALTER TABLE "departure_evidence" ADD CONSTRAINT "departure_evidence_departure_id_fkey" FOREIGN KEY ("departure_id") REFERENCES "departures"("departure_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "departure_evidence" ADD CONSTRAINT "departure_evidence_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "host_profiles"("host_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "payouts" ADD COLUMN "cf_transfer_id" TEXT,
ADD COLUMN "cf_batch_id" TEXT,
ADD COLUMN "evidence_id" TEXT,
ADD COLUMN "clearance_at" TIMESTAMP(3),
ADD COLUMN "hold_reason" TEXT,
ADD COLUMN "held_by" TEXT,
ADD COLUMN "held_at" TIMESTAMP(3),
ADD COLUMN "refunded_amount" BIGINT NOT NULL DEFAULT 0;

-- CreateIndex
CREATE UNIQUE INDEX "payouts_cf_transfer_id_key" ON "payouts"("cf_transfer_id");

-- CreateIndex
CREATE INDEX "payouts_evidence_id_idx" ON "payouts"("evidence_id");
