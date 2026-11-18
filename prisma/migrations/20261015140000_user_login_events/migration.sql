-- CreateTable
CREATE TABLE IF NOT EXISTS "user_login_events" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "is_signup" BOOLEAN NOT NULL DEFAULT false,
    "client" TEXT NOT NULL,
    "platform" TEXT,
    "google_client" TEXT,
    "device_type" TEXT,
    "os" TEXT,
    "browser" TEXT,
    "app_version" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_login_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "user_login_events_user_id_created_at_idx" ON "user_login_events"("user_id", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "user_login_events_method_client_idx" ON "user_login_events"("method", "client");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "user_login_events_created_at_idx" ON "user_login_events"("created_at");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "user_login_events" ADD CONSTRAINT "user_login_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
