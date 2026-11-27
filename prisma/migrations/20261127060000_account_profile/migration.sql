ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "passwordChangedAt" TIMESTAMP(3),
  ADD COLUMN "avatarUrl" TEXT,
  ADD COLUMN "avatarPublicId" TEXT;
