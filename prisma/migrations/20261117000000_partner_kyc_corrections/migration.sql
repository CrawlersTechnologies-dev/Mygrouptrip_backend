-- Partner KYC corrections (K4, K7, K8, K12)
ALTER TABLE "host_kyc"
  ADD COLUMN "pan_check_valid" BOOLEAN,
  ADD COLUMN "pan_registered_name" TEXT,
  ADD COLUMN "pan_name_match" TEXT,
  ADD COLUMN "pan_name_score" DOUBLE PRECISION,
  ADD COLUMN "pan_check_ref" TEXT,
  ADD COLUMN "pan_checked_at" TIMESTAMP(3);

ALTER TABLE "host_review_history"
  ADD COLUMN "actor_type" TEXT NOT NULL DEFAULT 'admin',
  ADD COLUMN "note" TEXT;

-- Earlier partner submissions were stored with the applicant as "admin".
UPDATE "host_review_history" SET "actor_type" = 'partner', "note" = "rejection_reason", "rejection_reason" = NULL
  WHERE "admin_name" = 'Agency Applicant';

ALTER TABLE "host_profiles"
  ADD COLUMN "correction_fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "corrections_submitted_at" TIMESTAMP(3);

-- Align the stored value with HOST_STATUSES.NEEDS_CHANGES (admin filter looks for it).
UPDATE "host_profiles" SET "status" = 'needs_changes' WHERE lower("status") = 'changes_requested';
