-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "admin_role" TEXT;

-- Admins that existed before team roles already had full control, so they stay Super Admins.
UPDATE "users" SET "admin_role" = 'SUPER_ADMIN'
WHERE UPPER(TRIM("role")) = 'ADMIN' AND "admin_role" IS NULL;
