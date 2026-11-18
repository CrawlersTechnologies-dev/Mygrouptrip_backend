ALTER TABLE "bookings" ADD COLUMN "travelers" JSONB, ADD COLUMN "checkout_expires_at" TIMESTAMP(3), ADD COLUMN "payment_session_id" TEXT;
