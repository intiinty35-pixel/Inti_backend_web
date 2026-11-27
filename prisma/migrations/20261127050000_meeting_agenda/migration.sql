CREATE TYPE "MeetingStatus" AS ENUM ('PENDING', 'CONFIRMED', 'RESCHEDULING', 'REJECTED', 'CANCELLED', 'COMPLETED');
CREATE TYPE "MeetingMode" AS ENUM ('VIRTUAL', 'VISIT', 'PHONE');
CREATE TABLE "meeting_schedules" (
  "ownerId" TEXT PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "duration" INTEGER NOT NULL DEFAULT 30 CHECK ("duration" BETWEEN 15 AND 120),
  "windows" JSONB NOT NULL,
  "blockedDates" TEXT[] DEFAULT ARRAY[]::TEXT[]
);
CREATE TABLE "meetings" (
  "id" TEXT PRIMARY KEY,
  "ownerId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "propertyId" TEXT REFERENCES "properties"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "propertyTitle" TEXT NOT NULL,
  "mode" "MeetingMode" NOT NULL,
  "status" "MeetingStatus" NOT NULL DEFAULT 'PENDING',
  "startsAt" TIMESTAMP(3) NOT NULL,
  "endsAt" TIMESTAMP(3) NOT NULL CHECK ("endsAt" > "startsAt"),
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "message" TEXT,
  "proposalHash" TEXT,
  "reminderAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "meetings_proposalHash_key" ON "meetings"("proposalHash");
CREATE INDEX "meetings_ownerId_startsAt_idx" ON "meetings"("ownerId", "startsAt");
CREATE INDEX "meetings_status_startsAt_idx" ON "meetings"("status", "startsAt");
