-- AlterTable
ALTER TABLE "agency_conversations" ADD COLUMN IF NOT EXISTS "tour_id" TEXT;
ALTER TABLE "agency_conversations" ADD COLUMN IF NOT EXISTS "trip_name" TEXT;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "agency_conversations_tour_id_idx" ON "agency_conversations"("tour_id");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'agency_conversations_tour_id_fkey'
  ) THEN
    ALTER TABLE "agency_conversations" ADD CONSTRAINT "agency_conversations_tour_id_fkey" 
    FOREIGN KEY ("tour_id") REFERENCES "tours"("tour_id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
