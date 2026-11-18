-- AlterTable
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "category" TEXT NOT NULL DEFAULT 'general';
