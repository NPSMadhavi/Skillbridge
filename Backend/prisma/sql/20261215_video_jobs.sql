-- Video generation tables: runs, per-lesson/per-language tasks and published outputs.
-- Additive and idempotent: safe to run again on any tenant database. Names follow Prisma's
-- conventions so `prisma db push` sees no difference with schema.prisma.
-- Applied by: node scripts/applyVideoTables.js

CREATE TABLE IF NOT EXISTS "VideoProject" (
  "id"            TEXT         NOT NULL,
  "courseId"      TEXT         NOT NULL,
  "avatarProfile" TEXT         NOT NULL DEFAULT 'female_teacher_01',
  "layout"        TEXT         NOT NULL DEFAULT 'avatar_with_slides',
  "languages"     JSONB        NOT NULL,
  "status"        TEXT         NOT NULL DEFAULT 'QUEUED',
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VideoProject_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "VideoProject_courseId_idx" ON "VideoProject"("courseId");

CREATE TABLE IF NOT EXISTS "VideoJob" (
  "id"           TEXT         NOT NULL,
  "projectId"    TEXT         NOT NULL,
  "gatewayJobId" TEXT,
  "status"       TEXT         NOT NULL DEFAULT 'QUEUED',
  "progress"     INTEGER      NOT NULL DEFAULT 0,
  "error"        TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VideoJob_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "courseId"        TEXT;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "languages"       JSONB;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "trigger"         TEXT;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "ownerId"         TEXT;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "heartbeatAt"     TIMESTAMP(3);
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "lessonsTotal"    INTEGER;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "currentLessonId" TEXT;
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "startedAt"       TIMESTAMP(3);
ALTER TABLE "VideoJob" ADD COLUMN IF NOT EXISTS "finishedAt"      TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "VideoJob_projectId_idx"       ON "VideoJob"("projectId");
CREATE INDEX IF NOT EXISTS "VideoJob_gatewayJobId_idx"    ON "VideoJob"("gatewayJobId");
CREATE INDEX IF NOT EXISTS "VideoJob_courseId_status_idx" ON "VideoJob"("courseId", "status");

CREATE TABLE IF NOT EXISTS "VideoJobTask" (
  "id"           TEXT         NOT NULL,
  "jobId"        TEXT         NOT NULL,
  "lessonId"     TEXT,
  "lessonNumber" INTEGER,
  "languageCode" TEXT         NOT NULL,
  "status"       TEXT         NOT NULL DEFAULT 'QUEUED',
  "progress"     INTEGER      NOT NULL DEFAULT 0,
  "error"        TEXT,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VideoJobTask_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "VideoJobTask" ADD COLUMN IF NOT EXISTS "engineJobId" TEXT;
ALTER TABLE "VideoJobTask" ADD COLUMN IF NOT EXISTS "attempts"    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "VideoJobTask" ADD COLUMN IF NOT EXISTS "durationSec" DOUBLE PRECISION;
ALTER TABLE "VideoJobTask" ADD COLUMN IF NOT EXISTS "startedAt"   TIMESTAMP(3);
ALTER TABLE "VideoJobTask" ADD COLUMN IF NOT EXISTS "finishedAt"  TIMESTAMP(3);
CREATE UNIQUE INDEX IF NOT EXISTS "VideoJobTask_jobId_lessonId_languageCode_key" ON "VideoJobTask"("jobId", "lessonId", "languageCode");
CREATE INDEX IF NOT EXISTS "VideoJobTask_jobId_idx" ON "VideoJobTask"("jobId");

CREATE TABLE IF NOT EXISTS "VideoOutput" (
  "id"           TEXT         NOT NULL,
  "projectId"    TEXT,
  "courseId"     TEXT         NOT NULL,
  "lessonId"     TEXT,
  "lessonNumber" INTEGER,
  "languageCode" TEXT         NOT NULL,
  "videoUrl"     TEXT         NOT NULL,
  "subtitleUrl"  TEXT,
  "filePath"     TEXT,
  "subtitlePath" TEXT,
  "durationSec"  INTEGER,
  "isPublished"  BOOLEAN      NOT NULL DEFAULT true,
  "createdAt"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"    TIMESTAMP(3) NOT NULL,
  CONSTRAINT "VideoOutput_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "jobId"          TEXT;
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "scenes"         JSONB;
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "hasSubtitles"   BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "approvalStatus" TEXT    NOT NULL DEFAULT 'APPROVED';
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "approvedAt"     TIMESTAMP(3);
ALTER TABLE "VideoOutput" ADD COLUMN IF NOT EXISTS "approvedBy"     TEXT;
CREATE INDEX IF NOT EXISTS "VideoOutput_courseId_languageCode_idx"          ON "VideoOutput"("courseId", "languageCode");
CREATE INDEX IF NOT EXISTS "VideoOutput_courseId_lessonId_languageCode_idx" ON "VideoOutput"("courseId", "lessonId", "languageCode");

-- Foreign keys (added only when missing).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VideoProject_courseId_fkey') THEN
    ALTER TABLE "VideoProject" ADD CONSTRAINT "VideoProject_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VideoJob_projectId_fkey') THEN
    ALTER TABLE "VideoJob" ADD CONSTRAINT "VideoJob_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "VideoProject"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VideoJobTask_jobId_fkey') THEN
    ALTER TABLE "VideoJobTask" ADD CONSTRAINT "VideoJobTask_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "VideoJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VideoOutput_projectId_fkey') THEN
    ALTER TABLE "VideoOutput" ADD CONSTRAINT "VideoOutput_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "VideoProject"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'VideoOutput_courseId_fkey') THEN
    ALTER TABLE "VideoOutput" ADD CONSTRAINT "VideoOutput_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
