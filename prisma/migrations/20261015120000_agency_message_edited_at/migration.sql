-- AlterTable
ALTER TABLE "agency_conversation_messages" ADD COLUMN IF NOT EXISTS "edited_at" TIMESTAMP(3);
ALTER TABLE "agency_conversation_messages" ADD COLUMN IF NOT EXISTS "reply_to_id" TEXT;
ALTER TABLE "agency_conversation_messages" ADD COLUMN IF NOT EXISTS "reply_to_text" TEXT;
ALTER TABLE "agency_conversation_messages" ADD COLUMN IF NOT EXISTS "reply_to_sender_role" TEXT;
