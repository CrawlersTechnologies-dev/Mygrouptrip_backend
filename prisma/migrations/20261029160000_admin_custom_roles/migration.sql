-- CreateTable
CREATE TABLE IF NOT EXISTS "admin_role_definitions" (
    "role_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_role_definitions_pkey" PRIMARY KEY ("role_id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "admin_role_definitions_name_key" ON "admin_role_definitions"("name");

-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "admin_role_id" TEXT;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_admin_role_id_fkey" FOREIGN KEY ("admin_role_id") REFERENCES "admin_role_definitions"("role_id") ON DELETE RESTRICT ON UPDATE CASCADE;
