import express from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../config/prisma.js';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import videoGenerationService from '../services/videoGenerationService.js';
import aiConfig from '../config/aiConfig.js';
import { checkCourseAccess, generateLessonVideosForCourse } from './courses.js';
import videoJobStore from '../services/videoJobStore.js';

const router = express.Router();

const ADMIN_ROLES = ['ADMIN', 'SUPERADMIN', 'SUPER_ADMIN'];
const isAdmin = (req) => ADMIN_ROLES.includes(String(req.user?.role || '').toUpperCase());
/** Students see a video only when it is published and approved; admins see every video. */
const visibleTo = (req, row) => isAdmin(req) || (row.isPublished !== false && String(row.approvalStatus || 'APPROVED') === 'APPROVED');

/**
 * Stream / subtitle access: the course must exist in the caller's own company database (tenant
 * boundary) and be open to a student, who may only see a published, approved video. 404 otherwise, so
 * nothing is revealed about videos the caller may not see.
 */
async function canOpenVideo(req, courseId, videoId) {
  const targetPrisma = req.prisma || prisma;
  const course = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { id: true } }).catch(() => null);
  if (!course) return false;
  if (isAdmin(req)) return true;
  if (!(await checkCourseAccess(req, courseId))) return false;
  try {
    const row = await videoJobStore.getOutput(targetPrisma, videoId);
    return !row || visibleTo(req, row); // no record: a video made before records existed
  } catch (_) {
    return true; // no VideoOutput table on this tenant yet
  }
}

function parseCurriculum(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return raw;
}

function buildVideoId(courseId, languageCode, lessonId = null) {
  return lessonId
    ? `${courseId}__${languageCode}__${lessonId}`
    : `${courseId}__${languageCode}`;
}

function parseVideoId(videoId) {
  const parts = String(videoId || '').split('__');
  return {
    courseId: path.basename(parts[0] || ''),
    languageCode: path.basename(parts[1] || 'en'),
    lessonId: parts[2] || null,
  };
}

function videoFile(videoId) {
  const { courseId, languageCode, lessonId } = parseVideoId(videoId);
  const dir = lessonId
    ? videoGenerationService.getLessonVideoDir(courseId, languageCode, lessonId)
    : path.join(videoGenerationService.getCourseVideosDir(courseId), languageCode);
  return path.join(dir, 'lesson.mp4');
}

/** Changes whenever the video is made again; null when there is no file. */
function videoVersion(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? String(Math.floor(stat.mtimeMs)) : null;
}

/** The link to a video, different for each version: a browser that mixes two versions freezes or shows an error. */
function streamUrl(videoId) {
  const version = videoVersion(videoFile(videoId));
  return `/api/v1/videos/${videoId}/stream${version ? `?v=${version}` : ''}`;
}

/**
 * Collect all published VideoOutput records for a course from curriculum.videoGeneration
 * and/or existing files under Backend/uploads/courses/<courseId>/videos/.
 */
function collectPublishedVideoOutputs(course) {
  const courseId = String(course.id);
  const curr = parseCurriculum(course.curriculum);
  const vg = curr.videoGeneration || {};
  const lessons = Array.isArray(curr.lessons) ? curr.lessons : [];
  const videosDir = videoGenerationService.getCourseVideosDir(courseId);

  const outputs = [];
  const seenKeys = new Set();

  // 1. Explicit VideoOutput records if stored
  if (Array.isArray(vg.outputs)) {
    for (const out of vg.outputs) {
      if (!out || out.isPublished === false) continue;
      const lang = out.languageCode || out.language || 'en';
      const id = out.id || buildVideoId(courseId, lang, out.lessonId || null);
      const key = `${lang}::${out.lessonId || 'course'}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      outputs.push({
        id,
        courseId,
        lessonId: out.lessonId ?? null,
        lessonNumber: out.lessonNumber ?? null,
        languageCode: lang,
        videoUrl: `/api/v1/videos/${id}/stream`,
        subtitleUrl: out.subtitleUrl || `/api/v1/videos/${id}/subtitles`,
        durationSec: out.durationSec || out.durationSeconds || null,
        scenes: Array.isArray(out.scenes) ? out.scenes : null,
        isPublished: true,
      });
    }
  }

  // 2. Synthesize from vg.videos map (created by videoGenerationService)
  const videosMap = vg.videos || {};
  for (const [lang, entry] of Object.entries(videosMap)) {
    if (!entry) continue;
    const key = `${lang}::course`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const id = buildVideoId(courseId, lang);
    outputs.push({
      id,
      courseId,
      lessonId: null,
      lessonNumber: null,
      languageCode: lang,
      videoUrl: `/api/v1/videos/${id}/stream`,
      subtitleUrl: `/api/v1/videos/${id}/subtitles`,
      durationSec: entry.durationSeconds || entry.durationSec || null,
      isPublished: true,
    });
  }

  // 3. Disk fallback if files exist under uploads/courses/<courseId>/videos/<lang>/lesson.mp4
  if (fs.existsSync(videosDir)) {
    for (const langDir of fs.readdirSync(videosDir)) {
      const fullLangDir = path.join(videosDir, langDir);
      if (!fs.statSync(fullLangDir).isDirectory()) continue;
      const mp4Path = path.join(fullLangDir, 'lesson.mp4');
      if (!fs.existsSync(mp4Path)) continue;
      const key = `${langDir}::course`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const id = buildVideoId(courseId, langDir);
      outputs.push({
        id,
        courseId,
        lessonId: null,
        lessonNumber: null,
        languageCode: langDir,
        videoUrl: `/api/v1/videos/${id}/stream`,
        subtitleUrl: `/api/v1/videos/${id}/subtitles`,
        durationSec: null,
        isPublished: true,
      });
    }
  }

  // Also attach lesson-level convenience metadata if lessons exist
  return {
    outputs,
    videoGeneration: vg,
    lessonsCount: lessons.length,
  };
}

// 1. GET /api/v1/courses/:courseId/videos — return all published VideoOutput records for the course
router.get('/courses/:courseId/videos', authenticateToken, async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const course = await targetPrisma.course.findUnique({
      where: { id: req.params.courseId },
      select: { id: true, title: true, curriculum: true },
    });
    if (!course) {
      return res.status(404).json({ error: 'Course not found.' });
    }
    if (!(await checkCourseAccess(req, course.id))) {
      return res.status(403).json({ error: 'Access denied. You are not assigned to this course.' });
    }

    const { outputs, videoGeneration } = collectPublishedVideoOutputs(course);

    // VideoOutput records are authoritative (approval, publish state); the curriculum list
    // covers videos made before the records existed.
    let dbOutputs = [];
    try {
      dbOutputs = await videoJobStore.listOutputs(targetPrisma, course.id);
    } catch (_) { /* no VideoOutput table on this tenant yet */ }
    const keyOf = (v) => `${v.languageCode}::${v.lessonId == null ? 'course' : String(v.lessonId)}`;
    const recorded = new Map(dbOutputs.map((row) => [keyOf(row), row]));

    const merged = [];
    for (const out of outputs) {
      const row = recorded.get(keyOf(out));
      if (row) {
        recorded.delete(keyOf(out));
        if (!visibleTo(req, row)) continue;
        merged.push({
          ...out,
          lessonId: row.lessonId ?? out.lessonId,
          scenes: Array.isArray(row.scenes) && row.scenes.length ? row.scenes : out.scenes,
          durationSec: row.durationSec ?? out.durationSec,
          ...(isAdmin(req) ? { approvalStatus: row.approvalStatus, isPublished: row.isPublished, approvedAt: row.approvedAt } : {}),
        });
      } else {
        merged.push(out);
      }
    }
    // Records whose curriculum entry is gone (e.g. curriculum rewritten): still listed.
    for (const row of recorded.values()) {
      if (!visibleTo(req, row)) continue;
      merged.push({
        id: row.id,
        courseId: course.id,
        lessonId: row.lessonId,
        lessonNumber: row.lessonNumber,
        languageCode: row.languageCode,
        videoUrl: row.videoUrl,
        subtitleUrl: row.subtitleUrl,
        durationSec: row.durationSec,
        scenes: Array.isArray(row.scenes) ? row.scenes : null,
        isPublished: row.isPublished,
        ...(isAdmin(req) ? { approvalStatus: row.approvalStatus } : {}),
      });
    }

    return res.json({
      courseId: course.id,
      videos: merged.map((v) => ({ ...v, videoUrl: streamUrl(v.id) })),
      // running=false with an in-progress status means the run was interrupted (backend restart).
      videoGeneration: videoGenerationService.describeVideoGeneration(course.id, videoGeneration, { admin: isAdmin(req) }),
    });
  } catch (err) {
    console.error('[Videos] Failed to fetch course videos:', err.message);
    return res.status(500).json({ error: 'Failed to load course videos.' });
  }
});

// 2. POST /api/v1/courses/:courseId/video-projects — submit Gateway video job, poll, download, & publish VideoOutputs
router.post('/courses/:courseId/video-projects', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const course = await targetPrisma.course.findUnique({
      where: { id: req.params.courseId },
      select: { id: true, curriculum: true },
    });
    if (!course) {
      return res.status(404).json({ error: 'Course not found.' });
    }
    // Another backend on this database is already generating this course: do not start a second run.
    try {
      const elsewhere = await videoJobStore.liveRunElsewhere(targetPrisma, course.id);
      if (elsewhere) {
        return res.status(409).json({ error: 'Videos for this course are already being generated. Wait for that run to finish, or cancel it first.' });
      }
    } catch (_) { /* no run table on this tenant yet */ }
    const prevStatus = String(parseCurriculum(course.curriculum)?.videoGeneration?.status || '').toUpperCase();
    // After a finished run, Generate means "regenerate everything"; otherwise continue where it stopped.
    const resume = prevStatus !== 'COMPLETED';
    const requested = Array.isArray(req.body?.languages) ? req.body.languages.map((l) => String(l).toLowerCase()) : [];
    const languages = requested.length ? requested : aiConfig.video.languages;
    const lessonIds = Array.isArray(req.body?.lessonIds) ? req.body.lessonIds : null;

    res.status(202).json({
      message: 'Lesson videos queued for generation.',
      courseId: course.id,
      status: 'QUEUED',
      languages,
      layout: aiConfig.video.layout,
    });

    setImmediate(() => {
      generateLessonVideosForCourse({ targetPrisma, courseId: course.id, languages, lessonIds, tenantCode: req.tenantCode, resume, trigger: 'admin' })
        .catch((bgErr) => console.warn(`[VideoProject] Background generation failed for ${course.id}:`, bgErr.message));
    });
  } catch (err) {
    console.error('[VideoProject] Error queuing video project:', err.message);
    return res.status(500).json({ error: 'Failed to queue video project.' });
  }
});

// Admin: everything the video dashboard shows for one course: settings in force, the live run,
// the latest run's lesson x language tasks, and every video with its review state.
router.get('/courses/:courseId/video-dashboard', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const course = await targetPrisma.course.findUnique({
      where: { id: req.params.courseId },
      select: { id: true, title: true, curriculum: true },
    });
    if (!course) return res.status(404).json({ error: 'Course not found.' });
    const curr = parseCurriculum(course.curriculum);
    const lessons = (Array.isArray(curr.lessons) ? curr.lessons : []).map((l, i) => ({
      id: l.id, number: i + 1, title: l.title || `Lesson ${i + 1}`,
      hasLecture: Boolean(l.lectureBeats?.[aiConfig.lecture.baseLanguage]?.length),
      lectureStyle: l.lectureStyles?.[aiConfig.lecture.baseLanguage] || null,
    }));
    let run = null;
    let records = [];
    try {
      run = await videoJobStore.latestRun(targetPrisma, course.id);
      records = await videoJobStore.listOutputs(targetPrisma, course.id);
    } catch (_) { /* no video tables on this tenant yet */ }
    const recorded = new Map(records.map((r) => [r.id, r]));
    const { outputs } = collectPublishedVideoOutputs(course);
    // Videos made before records existed: listed as live (approved, published), no record yet.
    const videos = [
      ...records.map((r) => ({ ...r, recorded: true })),
      ...outputs.filter((o) => !recorded.has(o.id)).map((o) => ({ ...o, approvalStatus: 'APPROVED', isPublished: true, recorded: false })),
    ].map((v) => {
      const out = (curr.videoGeneration?.outputs || []).find((o) => o.id === v.id) || {};
      return {
        id: v.id,
        lessonId: v.lessonId == null ? null : String(v.lessonId),
        lessonNumber: v.lessonNumber ?? out.lessonNumber ?? null,
        languageCode: v.languageCode,
        videoUrl: streamUrl(v.id),
        subtitleUrl: v.hasSubtitles || out.hasSubtitles ? (v.subtitleUrl || `/api/v1/videos/${v.id}/subtitles`) : null,
        durationSec: v.durationSec ?? out.durationSec ?? null,
        scenes: Array.isArray(v.scenes) && v.scenes.length ? v.scenes : (out.scenes || []),
        resolution: out.resolution || null,
        avatar: Boolean(out.avatar),
        approvalStatus: v.approvalStatus || 'APPROVED',
        isPublished: v.isPublished !== false,
        approvedAt: v.approvedAt || null,
        updatedAt: v.updatedAt || out.createdAt || null,
        recorded: v.recorded,
      };
    });
    res.json({
      courseId: course.id,
      title: course.title,
      settings: {
        languages: aiConfig.video.languages,
        baseLanguage: aiConfig.lecture.baseLanguage,
        lectureStyle: aiConfig.lecture.style,
        layout: aiConfig.video.layout,
        avatar: aiConfig.video.avatar.enabled,
        resolution: aiConfig.video.resolution,
        fps: aiConfig.video.fps,
        requireApproval: aiConfig.video.requireApproval,
        autoGenerate: aiConfig.video.autoGenerate,
      },
      live: videoGenerationService.describeVideoGeneration(course.id, curr.videoGeneration || null, { admin: true }),
      run: run && {
        id: run.id, status: run.status, progress: run.progress, error: run.error, trigger: run.trigger,
        languages: run.languages, lessonsTotal: run.lessonsTotal, currentLessonId: run.currentLessonId,
        startedAt: run.startedAt, finishedAt: run.finishedAt, heartbeatAt: run.heartbeatAt,
        tasks: run.tasks.map((t) => ({ ...t, lessonId: t.lessonId == null ? null : String(t.lessonId) })),
      },
      lessons,
      videos,
    });
  } catch (err) {
    console.error('[Videos] Dashboard error:', err.message);
    res.status(500).json({ error: 'Could not load the video dashboard.' });
  }
});

// Admin review of one video: { action: approve | reject | publish | unpublish }.
router.post('/videos/:videoId/review', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const action = String(req.body?.action || '').toLowerCase();
    if (!['approve', 'reject', 'publish', 'unpublish'].includes(action)) {
      return res.status(400).json({ error: 'Action must be approve, reject, publish or unpublish.' });
    }
    const videoId = req.params.videoId;
    const { courseId } = parseVideoId(videoId);
    const course = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { id: true, curriculum: true } });
    if (!course) return res.status(404).json({ error: 'Video not found.' });

    let row = await videoJobStore.getOutput(targetPrisma, videoId);
    if (!row) {
      // A video made before records existed: create its record (it was live) before changing it.
      const out = collectPublishedVideoOutputs(course).outputs.find((o) => o.id === videoId);
      if (!out) return res.status(404).json({ error: 'Video not found.' });
      const { languageCode, lessonId } = parseVideoId(videoId);
      const dir = lessonId
        ? videoGenerationService.getLessonVideoDir(courseId, languageCode, lessonId)
        : path.join(videoGenerationService.getCourseVideosDir(courseId), languageCode);
      await videoJobStore.saveOutput(targetPrisma, {
        ...out,
        courseId,
        approvalStatus: 'APPROVED',
        filePath: path.join(dir, 'lesson.mp4'),
        hasSubtitles: fs.existsSync(path.join(dir, `${languageCode}.srt`)) || fs.existsSync(path.join(dir, `${languageCode}.vtt`)),
      });
    }
    row = await videoJobStore.setOutputState(targetPrisma, videoId, action, req.user?.id ? String(req.user.id) : null);
    console.log(`[Videos] ${action} ${videoId} by ${req.user?.id || 'admin'}`);
    res.json({ video: row });
  } catch (err) {
    console.error('[Videos] Review error:', err.message);
    res.status(500).json({ error: 'Could not update the video.' });
  }
});

// Admin: stop the course's video run (here or on another backend). Videos already made are kept.
router.post('/courses/:courseId/videos/cancel', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const course = await targetPrisma.course.findUnique({ where: { id: req.params.courseId }, select: { id: true, curriculum: true } });
    if (!course) return res.status(404).json({ error: 'Course not found.' });
    const curr = parseCurriculum(course.curriculum);
    videoGenerationService.cancelCoursePoll(course.id, { engineJobId: curr.videoGeneration?.currentJobId });
    try { await videoJobStore.cancelRuns(targetPrisma, course.id, 'Cancelled by an admin'); } catch (_) { /* no run table */ }
    await videoGenerationService.updateCourseVideoState(targetPrisma, course.id, {
      status: 'CANCELLED', currentJobId: null, currentLessonId: null, currentLessonTitle: null,
    });
    res.json({ status: 'CANCELLED' });
  } catch (err) {
    console.error('[Videos] Cancel error:', err.message);
    res.status(500).json({ error: 'Could not cancel the run.' });
  }
});

// Admin: make again only the lesson videos that failed in the latest run (other videos are kept).
router.post('/courses/:courseId/videos/retry-failed', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const course = await targetPrisma.course.findUnique({ where: { id: req.params.courseId }, select: { id: true, curriculum: true } });
    if (!course) return res.status(404).json({ error: 'Course not found.' });
    try {
      if (await videoJobStore.liveRunElsewhere(targetPrisma, course.id)) {
        return res.status(409).json({ error: 'Videos for this course are already being generated.' });
      }
    } catch (_) { /* no run table */ }
    if (videoGenerationService.isCourseVideoRunning(course.id)) {
      return res.status(409).json({ error: 'Videos for this course are already being generated.' });
    }
    const curr = parseCurriculum(course.curriculum);
    let failed = [];
    try {
      const run = await videoJobStore.latestRun(targetPrisma, course.id);
      failed = (run?.tasks || []).filter((t) => ['FAILED', 'CANCELLED'].includes(String(t.status).toUpperCase()));
    } catch (_) { /* no run table */ }
    if (!failed.length) {
      failed = (curr.videoGeneration?.failedLessons || []).flatMap((f) => (f.languages || []).map((l) => ({ lessonId: f.lessonId, languageCode: l })));
    }
    if (!failed.length) return res.status(400).json({ error: 'No failed lesson videos to retry.' });
    const lessonIds = [...new Set(failed.map((t) => String(t.lessonId)))];
    const languages = [...new Set(failed.map((t) => String(t.languageCode).toLowerCase()))];
    res.status(202).json({ status: 'QUEUED', lessonIds, languages });
    setImmediate(() => {
      // resume: lesson + language pairs that already have a video are skipped.
      generateLessonVideosForCourse({ targetPrisma, courseId: course.id, languages, lessonIds, tenantCode: req.tenantCode, resume: true, trigger: 'retry' })
        .catch((err) => console.warn(`[Videos] Retry of failed videos for ${course.id} failed:`, err.message));
    });
  } catch (err) {
    console.error('[Videos] Retry-failed error:', err.message);
    res.status(500).json({ error: 'Could not retry the failed videos.' });
  }
});

// 3. GET /api/v1/videos/:videoId/stream — serve MP4 with HTTP 206 Range support & JWT (?token= or Bearer)
router.get('/videos/:videoId/stream', authenticateToken, async (req, res) => {
  try {
    const { courseId } = parseVideoId(req.params.videoId);
    if (!(await canOpenVideo(req, courseId, req.params.videoId))) {
      return res.status(404).json({ error: 'Video not found.' });
    }
    const file = videoFile(req.params.videoId);
    const version = videoVersion(file);
    // A link to a video that has since been made again: its remaining parts are gone, and parts of the
    // new file must not be joined to it. The player asks for the new link.
    if (!version || (req.query.v && req.query.v !== version)) {
      return res.status(404).json({ error: 'Video file not found.' });
    }
    return res.sendFile(file, {
      dotfiles: 'allow',
      cacheControl: false,
      headers: { 'Cache-Control': req.query.v ? 'private, max-age=3600' : 'private, no-cache' },
    }, (err) => {
      if (err && !res.headersSent) res.status(err.status || 500).json({ error: 'Failed to stream video.' });
    });
  } catch (err) {
    console.error('[Videos] Stream error:', err.message);
    return res.status(500).json({ error: 'Failed to stream video.' });
  }
});

// 4. GET /api/v1/videos/:videoId/subtitles — serve WebVTT (converted from .srt if needed)
router.get('/videos/:videoId/subtitles', authenticateToken, async (req, res) => {
  try {
    const { courseId, languageCode, lessonId } = parseVideoId(req.params.videoId);
    if (!(await canOpenVideo(req, courseId, req.params.videoId))) {
      return res.status(404).json({ error: 'Subtitles not found.' });
    }
    const langDir = lessonId
      ? videoGenerationService.getLessonVideoDir(courseId, languageCode, lessonId)
      : path.join(videoGenerationService.getCourseVideosDir(courseId), languageCode);
    const vttPath = path.join(langDir, `${languageCode}.vtt`);
    const srtPath = path.join(langDir, `${languageCode}.srt`);

    // Built from the SRT on every request (cheap), so caption splitting applies to existing videos too.
    if (fs.existsSync(srtPath)) {
      const srtRaw = fs.readFileSync(srtPath, 'utf-8');
      const vttContent = videoGenerationService.srtToVtt(srtRaw);
      try { fs.writeFileSync(vttPath, vttContent, 'utf-8'); } catch (_) {}
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'private, no-cache');
      return res.send(vttContent);
    }

    if (fs.existsSync(vttPath)) {
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return fs.createReadStream(vttPath).pipe(res);
    }

    return res.status(404).json({ error: 'Subtitle file not found.' });
  } catch (err) {
    console.error('[Videos] Subtitles error:', err.message);
    return res.status(500).json({ error: 'Failed to load subtitles.' });
  }
});

// 5. POST /api/v1/videos/:videoId/retry — retry video generation for a specific videoId/language
router.post('/videos/:videoId/retry', authenticateToken, requireRole(['ADMIN']), async (req, res) => {
  try {
    const targetPrisma = req.prisma || prisma;
    const { courseId, languageCode, lessonId } = parseVideoId(req.params.videoId);
    const course = await targetPrisma.course.findUnique({
      where: { id: courseId },
      select: { id: true },
    });
    if (!course) {
      return res.status(404).json({ error: 'Course not found.' });
    }
    const languages = Array.isArray(req.body?.languages) && req.body.languages.length
      ? req.body.languages
      : [languageCode || 'en'];

    res.status(202).json({
      message: `Retry queued for ${languageCode}${lessonId ? ` (lesson ${lessonId})` : ''}.`,
      courseId: course.id,
      videoId: req.params.videoId,
      languageCode,
      status: 'QUEUED',
    });

    setImmediate(() => {
      generateLessonVideosForCourse({
        targetPrisma,
        courseId: course.id,
        languages,
        lessonIds: lessonId ? [lessonId] : null,
        tenantCode: req.tenantCode,
        trigger: 'retry',
      }).catch((err) => console.warn(`[Videos] Retry failed for ${req.params.videoId}:`, err.message));
    });
  } catch (err) {
    console.error('[Videos] Retry error:', err.message);
    return res.status(500).json({ error: 'Failed to retry video generation.' });
  }
});

export default router;
