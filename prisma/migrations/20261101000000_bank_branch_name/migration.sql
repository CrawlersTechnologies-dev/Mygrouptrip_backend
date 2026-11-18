-- Branch metadata is captured from a server-verified receipt at save time.
-- Existing rows stay NULL; reading them must never trigger provider requests.
ALTER TABLE "host_bank_accounts" ADD COLUMN "branch_name" TEXT;
