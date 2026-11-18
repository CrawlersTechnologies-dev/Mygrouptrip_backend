-- AlterTable
ALTER TABLE "user_login_events" ADD COLUMN IF NOT EXISTS "device_model" TEXT;
ALTER TABLE "user_login_events" ADD COLUMN IF NOT EXISTS "device_brand" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "user_login_events_device_brand_idx" ON "user_login_events"("device_brand");
