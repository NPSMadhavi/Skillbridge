/**
 * Durable state of lesson video runs, in the tenant database (prisma/sql/20261215_video_jobs.sql):
 *   VideoJob      one run of a course (owner process + heartbeat = lease, so two backends on the
 *                 same database never run the same course at once)
 *   VideoJobTask  one lesson x language of a run, with its own status, error and engine job
 *   VideoOutput   a finished lesson video, with its approval state
 *
 * Raw SQL on purpose: it works whatever Prisma client is generated, and on every tenant database.
 * Every function throws on database errors; the runner decides what is fatal.
 */
import os from 'os';
import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import aiConfig from '../config/aiConfig.js';

// The columns are TIMESTAMP(3) WITHOUT TIME ZONE holding UTC, as Prisma writes them. The database
// session runs in local time (Asia/Calcutta), so a bare now() would store local time: always
// timezone('utc', now()).
const OWNER_ID = `${os.hostname()}:${process.pid}:${Date.now().toString(36)}`;
export const TERMINAL_JOB_STATUSES = ['COMPLETED', 'FAILED', 'CANCELLED'];

export function currentOwnerId() {
  return OWNER_ID;
}

const newId = () => crypto.randomUUID();
const leaseMs = () => aiConfig.video.jobStallMs;

async function ensureProject(tx, courseId, languages, layout) {
  const rows = await tx.$queryRaw`SELECT id FROM "VideoProject" WHERE "courseId" = ${courseId} ORDER BY "createdAt" ASC LIMIT 1`;
  if (rows.length) {
    await tx.$executeRaw`UPDATE "VideoProject" SET "languages" = ${JSON.stringify(languages)}::jsonb, "layout" = ${layout}, "updatedAt" = timezone('utc', now()) WHERE id = ${rows[0].id}`;
    return rows[0].id;
  }
  const id = newId();
  await tx.$executeRaw`
    INSERT INTO "VideoProject" (id, "courseId", "layout", "languages", "status", "createdAt", "updatedAt")
    VALUES (${id}, ${courseId}, ${layout}, ${JSON.stringify(languages)}::jsonb, 'ACTIVE', timezone('utc', now()), timezone('utc', now()))`;
  return id;
}

/**
 * Start a run for a course. Refuses when another process holds a live lease on the course
 * (returns { conflict }); older unfinished runs are marked CANCELLED ("superseded").
 * lessons: [{ id, number }]. Creates one QUEUED task per lesson x language.
 */
export async function claimRun(db, { courseId, languages, layout, lessons, trigger = 'admin' }) {
  return db.$transaction(async (tx) => {
    // Serialises claims for this course across every backend process using this database.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`video-run:${courseId}`}))`;
    // Lease freshness is decided by the database clock only (never mixed with this server's).
    const active = await tx.$queryRaw`
      SELECT id, "ownerId", "heartbeatAt", status,
             ("heartbeatAt" IS NOT NULL AND "heartbeatAt" > timezone('utc', now()) - make_interval(secs => ${leaseMs() / 1000})) AS fresh
      FROM "VideoJob"
      WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
    const live = active.find((j) => j.ownerId && j.ownerId !== OWNER_ID && j.fresh);
    if (live) return { conflict: { jobId: live.id, ownerId: live.ownerId, heartbeatAt: live.heartbeatAt, status: live.status } };

    if (active.length) {
      await tx.$executeRaw`
        UPDATE "VideoJobTask" SET status = 'CANCELLED', "updatedAt" = timezone('utc', now()), "finishedAt" = timezone('utc', now())
        WHERE "jobId" IN (SELECT id FROM "VideoJob" WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED'))
          AND status IN ('QUEUED', 'RUNNING')`;
      await tx.$executeRaw`
        UPDATE "VideoJob" SET status = 'CANCELLED', error = 'Superseded by a newer run', "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
        WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
    }

    const projectId = await ensureProject(tx, courseId, languages, layout);
    const jobId = newId();
    await tx.$executeRaw`
      INSERT INTO "VideoJob" (id, "projectId", "courseId", status, progress, "languages", "trigger", "ownerId",
                              "heartbeatAt", "lessonsTotal", "startedAt", "createdAt", "updatedAt")
      VALUES (${jobId}, ${projectId}, ${courseId}, 'QUEUED', 0, ${JSON.stringify(languages)}::jsonb, ${trigger}, ${OWNER_ID},
              timezone('utc', now()), ${lessons.length}, timezone('utc', now()), timezone('utc', now()), timezone('utc', now()))`;
    for (const lesson of lessons) {
      for (const lang of languages) {
        await tx.$executeRaw`
          INSERT INTO "VideoJobTask" (id, "jobId", "lessonId", "lessonNumber", "languageCode", status, "createdAt", "updatedAt")
          VALUES (${newId()}, ${jobId}, ${String(lesson.id)}, ${lesson.number ?? null}, ${String(lang)}, 'QUEUED', timezone('utc', now()), timezone('utc', now()))`;
      }
    }
    return { job: { id: jobId, projectId } };
  }, { timeout: 30000 });
}

/**
 * Progress + heartbeat. Returns false when this process no longer owns the run (cancelled, or
 * superseded by another process): the runner must stop.
 */
export async function heartbeat(db, jobId, { status = null, progress = null, currentLessonId = null, engineJobId = null } = {}) {
  const rows = await db.$queryRaw`
    UPDATE "VideoJob" SET
      "heartbeatAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now()),
      -- A finished or cancelled run keeps its status: a late heartbeat must not revive it.
      status = CASE WHEN status IN ('COMPLETED', 'FAILED', 'CANCELLED') THEN status ELSE COALESCE(${status}, status) END,
      progress = COALESCE(${progress === null ? null : Math.max(0, Math.min(100, Math.round(progress)))}::int, progress),
      "currentLessonId" = COALESCE(${currentLessonId === null ? null : String(currentLessonId)}, "currentLessonId"),
      "gatewayJobId" = COALESCE(${engineJobId}, "gatewayJobId")
    WHERE id = ${jobId}
    RETURNING status, "ownerId"`;
  const row = rows[0];
  return Boolean(row) && row.ownerId === OWNER_ID && !TERMINAL_JOB_STATUSES.includes(row.status);
}

export async function startTasks(db, jobId, lessonId, languages, engineJobId = null) {
  await db.$executeRaw`
    UPDATE "VideoJobTask" SET status = 'RUNNING', attempts = attempts + 1, error = NULL,
      "engineJobId" = COALESCE(${engineJobId}, "engineJobId"), "startedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
    WHERE "jobId" = ${jobId} AND "lessonId" = ${String(lessonId)} AND "languageCode" = ANY(${languages.map(String)})`;
}

export async function finishTask(db, jobId, lessonId, language, { status, error = null, durationSec = null }) {
  await db.$executeRaw`
    UPDATE "VideoJobTask" SET status = ${status}, error = ${error ? String(error).slice(0, 1000) : null},
      "durationSec" = ${durationSec}, progress = ${status === 'COMPLETED' || status === 'SKIPPED' ? 100 : 0},
      "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
    WHERE "jobId" = ${jobId} AND "lessonId" = ${String(lessonId)} AND "languageCode" = ${String(language)}`;
}

export async function finishRun(db, jobId, status, error = null) {
  await db.$executeRaw`
    UPDATE "VideoJobTask" SET status = 'CANCELLED', "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
    WHERE "jobId" = ${jobId} AND status IN ('QUEUED', 'RUNNING')`;
  await db.$executeRaw`
    UPDATE "VideoJob" SET status = ${status}, error = ${error ? String(error).slice(0, 2000) : null},
      progress = CASE WHEN ${status} = 'COMPLETED' THEN 100 ELSE progress END,
      "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now()), "heartbeatAt" = timezone('utc', now())
    WHERE id = ${jobId}`;
}

/** Mark the course's unfinished runs CANCELLED (admin cancel / delete); another process stops at its next heartbeat. */
export async function cancelRuns(db, courseId, reason = 'Cancelled') {
  await db.$executeRaw`
    UPDATE "VideoJobTask" SET status = 'CANCELLED', "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
    WHERE "jobId" IN (SELECT id FROM "VideoJob" WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED'))
      AND status IN ('QUEUED', 'RUNNING')`;
  await db.$executeRaw`
    UPDATE "VideoJob" SET status = 'CANCELLED', error = ${reason}, "finishedAt" = timezone('utc', now()), "updatedAt" = timezone('utc', now())
    WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`;
}

/** A live run of this course owned by another process (used to skip resuming it here). */
export async function liveRunElsewhere(db, courseId) {
  const rows = await db.$queryRaw`
    SELECT id, "ownerId", "heartbeatAt" FROM "VideoJob"
    WHERE "courseId" = ${courseId} AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
      AND "ownerId" IS NOT NULL AND "ownerId" <> ${OWNER_ID}
      AND "heartbeatAt" > timezone('utc', now()) - make_interval(secs => ${leaseMs() / 1000})
    LIMIT 1`;
  return rows[0] || null;
}

/**
 * Publish (insert or replace) a lesson video. A regenerated video goes back to PENDING when
 * approval is required (VIDEO_REQUIRE_APPROVAL), otherwise it is APPROVED at once.
 */
export async function saveOutput(db, out) {
  // A video made before records existed was already live: its record is created as approved.
  const approval = out.approvalStatus || (aiConfig.video.requireApproval ? 'PENDING' : 'APPROVED');
  await db.$executeRaw`
    INSERT INTO "VideoOutput" (id, "projectId", "courseId", "lessonId", "lessonNumber", "languageCode", "videoUrl",
      "subtitleUrl", "filePath", "subtitlePath", "durationSec", "isPublished", "jobId", scenes, "hasSubtitles",
      "approvalStatus", "approvedAt", "createdAt", "updatedAt")
    VALUES (${out.id}, ${out.projectId || null}, ${out.courseId}, ${out.lessonId == null ? null : String(out.lessonId)},
      ${out.lessonNumber ?? null}, ${out.languageCode}, ${out.videoUrl}, ${out.subtitleUrl || null}, ${out.filePath || null},
      ${out.subtitlePath || null}, ${out.durationSec == null ? null : Math.round(out.durationSec)}, true, ${out.jobId || null},
      ${JSON.stringify(out.scenes || [])}::jsonb, ${Boolean(out.hasSubtitles)}, ${approval},
      CASE WHEN ${approval} = 'APPROVED' THEN timezone('utc', now()) END, timezone('utc', now()), timezone('utc', now()))
    ON CONFLICT (id) DO UPDATE SET
      "projectId" = EXCLUDED."projectId", "lessonNumber" = EXCLUDED."lessonNumber", "videoUrl" = EXCLUDED."videoUrl",
      "subtitleUrl" = EXCLUDED."subtitleUrl", "filePath" = EXCLUDED."filePath", "subtitlePath" = EXCLUDED."subtitlePath",
      "durationSec" = EXCLUDED."durationSec", "jobId" = EXCLUDED."jobId", scenes = EXCLUDED.scenes,
      "hasSubtitles" = EXCLUDED."hasSubtitles", "approvalStatus" = EXCLUDED."approvalStatus",
      "approvedAt" = EXCLUDED."approvedAt", "approvedBy" = NULL, "updatedAt" = timezone('utc', now())`;
}

/**
 * Admin review of one video: approve (and publish), reject (and hide), publish or unpublish.
 * Students see a video only when it is published and approved. Returns the updated row.
 */
export async function setOutputState(db, id, action, userId = null) {
  const sets = {
    approve: Prisma.sql`"approvalStatus" = 'APPROVED', "isPublished" = true, "approvedAt" = timezone('utc', now()), "approvedBy" = ${userId}`,
    reject: Prisma.sql`"approvalStatus" = 'REJECTED', "isPublished" = false, "approvedAt" = NULL, "approvedBy" = ${userId}`,
    publish: Prisma.sql`"isPublished" = true`,
    unpublish: Prisma.sql`"isPublished" = false`,
  };
  if (!sets[action]) throw new Error(`Unknown video action: ${action}`);
  const rows = await db.$queryRaw`
    UPDATE "VideoOutput" SET ${sets[action]}, "updatedAt" = timezone('utc', now())
    WHERE id = ${id}
    RETURNING id, "courseId", "lessonId", "languageCode", "isPublished", "approvalStatus", "approvedAt", "approvedBy"`;
  return rows[0] || null;
}

export async function listOutputs(db, courseId) {
  return db.$queryRaw`
    SELECT id, "courseId", "lessonId", "lessonNumber", "languageCode", "videoUrl", "subtitleUrl", "durationSec",
           "isPublished", scenes, "hasSubtitles", "approvalStatus", "approvedAt", "approvedBy", "jobId", "updatedAt"
    FROM "VideoOutput" WHERE "courseId" = ${courseId}
    ORDER BY "lessonNumber" ASC NULLS LAST, "languageCode" ASC`;
}

export async function getOutput(db, id) {
  const rows = await db.$queryRaw`SELECT id, "courseId", "isPublished", "approvalStatus" FROM "VideoOutput" WHERE id = ${id}`;
  return rows[0] || null;
}

/** Latest run of a course with its tasks (admin dashboard). */
export async function latestRun(db, courseId) {
  const jobs = await db.$queryRaw`
    SELECT id, status, progress, error, "languages", "trigger", "ownerId", "heartbeatAt", "lessonsTotal",
           "currentLessonId", "startedAt", "finishedAt", "gatewayJobId"
    FROM "VideoJob" WHERE "courseId" = ${courseId} ORDER BY "createdAt" DESC LIMIT 1`;
  if (!jobs.length) return null;
  const tasks = await db.$queryRaw`
    SELECT "lessonId", "lessonNumber", "languageCode", status, error, attempts, "durationSec", "startedAt", "finishedAt"
    FROM "VideoJobTask" WHERE "jobId" = ${jobs[0].id} ORDER BY "lessonNumber" ASC NULLS LAST, "languageCode" ASC`;
  return { ...jobs[0], tasks };
}

/** Remove every video record of a course (the files are deleted by the caller). */
export async function deleteCourseVideoRecords(db, courseId) {
  await db.$executeRaw`DELETE FROM "VideoOutput" WHERE "courseId" = ${courseId}`;
  await db.$executeRaw`DELETE FROM "VideoProject" WHERE "courseId" = ${courseId}`; // cascades jobs and tasks
}

export default {
  currentOwnerId,
  claimRun,
  heartbeat,
  startTasks,
  finishTask,
  finishRun,
  cancelRuns,
  liveRunElsewhere,
  saveOutput,
  listOutputs,
  getOutput,
  setOutputState,
  latestRun,
  deleteCourseVideoRecords,
};
