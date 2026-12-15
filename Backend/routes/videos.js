import express from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../config/prisma.js';
import { authenticateToken, requireRole } from '../middleware/auth.js';
import videoGenerationService from '../services/videoGenerationService.js';
import aiConfig from '../config/aiConfig.js';
import { generateLessonVideosForCourse } from './courses.js';

const router = express.Router();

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

    const { outputs, videoGeneration } = collectPublishedVideoOutputs(course);

    // Merge with VideoOutput table records if the table exists on this tenant DB
    let dbOutputs = [];
    try {
      dbOutputs = await targetPrisma.videoOutput.findMany({
        where: { courseId: course.id, isPublished: true },
        orderBy: [{ lessonNumber: 'asc' }, { languageCode: 'asc' }],
      });
    } catch (_) {}

    const merged = [...dbOutputs];
    const seenIds = new Set(merged.map(v => `${v.languageCode}::${v.lessonId || 'course'}`));
    for (const out of outputs) {
      const k = `${out.languageCode}::${out.lessonId || 'course'}`;
      if (!seenIds.has(k)) {
        seenIds.add(k);
        merged.push(out);
      }
    }

    return res.json({
      courseId: course.id,
      videos: merged,
      // running=false with an in-progress status means the run was interrupted (backend restart).
      videoGeneration: videoGenerationService.describeVideoGeneration(course.id, videoGeneration),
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
      generateLessonVideosForCourse({ targetPrisma, courseId: course.id, languages, lessonIds, tenantCode: req.tenantCode, resume })
        .catch((bgErr) => console.warn(`[VideoProject] Background generation failed for ${course.id}:`, bgErr.message));
    });
  } catch (err) {
    console.error('[VideoProject] Error queuing video project:', err.message);
    return res.status(500).json({ error: err.message || 'Failed to queue video project.' });
  }
});

// 3. GET /api/v1/videos/:videoId/stream — serve MP4 with HTTP 206 Range support & JWT (?token= or Bearer)
router.get('/videos/:videoId/stream', authenticateToken, async (req, res) => {
  try {
    const { courseId, languageCode, lessonId } = parseVideoId(req.params.videoId);
    const langDir = lessonId
      ? videoGenerationService.getLessonVideoDir(courseId, languageCode, lessonId)
      : path.join(videoGenerationService.getCourseVideosDir(courseId), languageCode);
    const mp4Path = path.join(langDir, 'lesson.mp4');

    if (!fs.existsSync(mp4Path)) {
      return res.status(404).json({ error: 'Video file not found.' });
    }

    const stat = fs.statSync(mp4Path);
    const fileSize = stat.size;
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const safeStart = Number.isFinite(start) && start >= 0 ? start : 0;
      const safeEnd = Number.isFinite(end) && end < fileSize ? end : fileSize - 1;
      const chunksize = (safeEnd - safeStart) + 1;

      res.writeHead(206, {
        'Content-Range': `bytes ${safeStart}-${safeEnd}/${fileSize}`,
        'Content-Length': chunksize,
        'Content-Type': 'video/mp4',
      });
      return fs.createReadStream(mp4Path, { start: safeStart, end: safeEnd }).pipe(res);
    }

    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
    });
    return fs.createReadStream(mp4Path).pipe(res);
  } catch (err) {
    console.error('[Videos] Stream error:', err.message);
    return res.status(500).json({ error: 'Failed to stream video.' });
  }
});

// 4. GET /api/v1/videos/:videoId/subtitles — serve WebVTT (converted from .srt if needed)
router.get('/videos/:videoId/subtitles', authenticateToken, async (req, res) => {
  try {
    const { courseId, languageCode, lessonId } = parseVideoId(req.params.videoId);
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
      }).catch((err) => console.warn(`[Videos] Retry failed for ${req.params.videoId}:`, err.message));
    });
  } catch (err) {
    console.error('[Videos] Retry error:', err.message);
    return res.status(500).json({ error: 'Failed to retry video generation.' });
  }
});

export default router;
