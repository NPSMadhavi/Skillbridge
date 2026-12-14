import axios from 'axios';
import FormData from 'form-data';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { getChatGatewayUrl, getPythonServiceUrl, getGatewayHeaders } from '../config/gateway.js';

const DEFAULT_VIDEO_LANGUAGES = ['en', 'te', 'ta', 'bn', 'hi'];
const DEFAULT_AVATARS = ['female_teacher_01', 'male_teacher_01'];
const AVATAR_LAYOUTS = new Set(['avatar_with_slides', 'pip', 'fullscreen_avatar']);
const ACTIVE_POLLS = new Map();
const CANCELLED_COURSES = new Set();

export function cancelCoursePoll(courseId) {
  if (!courseId) return;
  CANCELLED_COURSES.add(String(courseId));
  ACTIVE_POLLS.delete(String(courseId));
}

function getVideoBaseUrl() {
  const base = getChatGatewayUrl() || getPythonServiceUrl();
  return `${String(base).replace(/\/+$/, '')}/api/v1/video-generation`;
}

/**
 * Convert SRT subtitle content into WebVTT so HTML5 <video><track> plays natively.
 */
export function srtToVtt(srtContent = '') {
  const body = String(srtContent || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .trim();
  return `WEBVTT\n\n${body}\n`;
}

export function getCourseVideosDir(courseId) {
  return path.join(process.cwd(), 'uploads', 'courses', String(courseId), 'videos');
}

export async function checkHealth() {
  const res = await axios.get(`${getVideoBaseUrl()}/health`, {
    headers: getGatewayHeaders(),
    timeout: 5000,
  });
  return res.data;
}

export async function getSupportedLanguages() {
  try {
    const res = await axios.get(`${getVideoBaseUrl()}/languages`, {
      headers: getGatewayHeaders(),
      timeout: 5000,
    });
    const list = res.data?.languages || res.data;
    return Array.isArray(list) && list.length > 0 ? list : DEFAULT_VIDEO_LANGUAGES;
  } catch {
    return DEFAULT_VIDEO_LANGUAGES;
  }
}

export async function getAvatars() {
  try {
    const res = await axios.get(`${getVideoBaseUrl()}/avatars`, {
      headers: getGatewayHeaders(),
      timeout: 5000,
    });
    const list = res.data?.avatars || res.data;
    return Array.isArray(list) && list.length > 0 ? list : DEFAULT_AVATARS;
  } catch {
    return DEFAULT_AVATARS;
  }
}

/**
 * Resolve requested layout with automatic fallback to slides_with_audio if avatar service (8096) is not ready.
 */
export async function resolveEffectiveLayout(requestedLayout = 'avatar_with_slides') {
  const normalized = String(requestedLayout || 'avatar_with_slides').trim();
  if (!AVATAR_LAYOUTS.has(normalized)) {
    return normalized;
  }
  try {
    const health = await checkHealth();
    const avatarInfo = health?.components?.avatar ?? health?.avatar ?? health?.services?.avatar;
    const avatarReady =
      avatarInfo === true ||
      avatarInfo === 'ok' ||
      avatarInfo === 'healthy' ||
      avatarInfo?.status === 'ok' ||
      avatarInfo?.status === 'healthy' ||
      avatarInfo?.available === true ||
      avatarInfo?.ready === true;

    if (avatarInfo !== undefined && !avatarReady) {
      console.warn('[VideoGen] Avatar service not ready; falling back to slides_with_audio layout.');
      return 'slides_with_audio';
    }
  } catch {
    // If health probe itself fails, keep requested layout or fallback only on explicit avatar unavailability
  }
  return normalized;
}

export async function createVideoJob({
  filePath = null,
  fileName = '',
  title = '',
  text = '',
  languages = DEFAULT_VIDEO_LANGUAGES,
  avatarProfile = 'female_teacher_01',
  layout = 'avatar_with_slides',
  resolution = '1920x1080',
  fps = 25,
  generateSubtitles = true,
  generateSceneVideos = true,
} = {}) {
  const effectiveLayout = await resolveEffectiveLayout(layout);
  const hasFile = Boolean(filePath && fs.existsSync(filePath));
  const payload = {
    input: {
      type: hasFile ? 'document' : 'text',
      title: String(title || 'Course Lesson').trim(),
      text: String(text || '').slice(0, 120000),
    },
    languages: Array.isArray(languages) && languages.length > 0 ? languages : DEFAULT_VIDEO_LANGUAGES,
    avatar: { profile: avatarProfile || 'female_teacher_01' },
    voice: { provider: 'microsoft_neural' },
    video: {
      resolution,
      fps,
      layout: effectiveLayout,
      format: 'mp4',
    },
    options: {
      generate_subtitles: Boolean(generateSubtitles),
      generate_scene_videos: Boolean(generateSceneVideos),
    },
  };

  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  if (hasFile) {
    form.append('file', fs.createReadStream(filePath), path.basename(fileName || filePath));
  }

  const res = await axios.post(`${getVideoBaseUrl()}/jobs`, form, {
    headers: { ...form.getHeaders(), ...getGatewayHeaders() },
    timeout: 60000,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });

  return {
    ...res.data,
    layoutUsed: effectiveLayout,
  };
}

export async function getJobStatus(jobId) {
  const res = await axios.get(`${getVideoBaseUrl()}/jobs/${encodeURIComponent(jobId)}`, {
    headers: getGatewayHeaders(),
    timeout: 15000,
  });
  return res.data;
}

export async function downloadOutputFile(jobId, language, filename, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const url = `${getVideoBaseUrl()}/outputs/${encodeURIComponent(jobId)}/${encodeURIComponent(language)}/${encodeURIComponent(filename)}`;
  const res = await axios.get(url, {
    headers: getGatewayHeaders({ Accept: '*/*' }),
    responseType: 'stream',
    timeout: 180000,
  });
  await pipeline(res.data, fs.createWriteStream(destPath));
  return destPath;
}

export async function deleteJob(jobId) {
  const res = await axios.delete(`${getVideoBaseUrl()}/jobs/${encodeURIComponent(jobId)}`, {
    headers: getGatewayHeaders(),
    timeout: 10000,
  });
  return res.data;
}

async function updateCourseVideoState(targetPrisma, courseId, patch) {
  const existing = await targetPrisma.course.findUnique({
    where: { id: courseId },
    select: { curriculum: true },
  });
  if (!existing) return null;
  const curr = typeof existing.curriculum === 'string'
    ? JSON.parse(existing.curriculum)
    : (existing.curriculum || {});

  const nextVideoGen = {
    ...(curr.videoGeneration || {}),
    ...patch,
    updatedAt: new Date().toISOString(),
  };

  const nextCurr = {
    ...curr,
    videoGeneration: nextVideoGen,
  };

  await targetPrisma.course.update({
    where: { id: courseId },
    data: { curriculum: nextCurr },
  });
  return nextVideoGen;
}

/**
 * Submit a video generation job, poll until completion, download MP4/SRT files locally,
 * and persist playback URLs in course.curriculum.videoGeneration.
 */
export async function generateAndSyncCourseVideos({
  targetPrisma,
  courseId,
  title,
  text = '',
  filePath = null,
  fileName = '',
  languages = DEFAULT_VIDEO_LANGUAGES,
  avatarProfile = 'female_teacher_01',
  layout = 'avatar_with_slides',
}) {
  if (ACTIVE_POLLS.has(courseId)) {
    return ACTIVE_POLLS.get(courseId);
  }
  CANCELLED_COURSES.delete(String(courseId));

  const runPromise = (async () => {
    let jobId = null;
    try {
      await updateCourseVideoState(targetPrisma, courseId, {
        status: 'QUEUED',
        progress: 0,
        error: null,
        languages,
        avatarProfile,
        requestedLayout: layout,
      });

      const job = await createVideoJob({
        filePath,
        fileName,
        title,
        text,
        languages,
        avatarProfile,
        layout,
      });

      jobId = job.job_id;
      await updateCourseVideoState(targetPrisma, courseId, {
        jobId,
        status: job.status || 'queued',
        progress: 5,
        layout: job.layoutUsed || layout,
        error: null,
      });

      // Poll every 5s up to 30 minutes
      const deadline = Date.now() + 30 * 60 * 1000;
      let latest = job;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5000));
        if (CANCELLED_COURSES.has(String(courseId))) {
          return null;
        }
        latest = await getJobStatus(jobId);
        const st = String(latest.status || '').toLowerCase();
        const prog = typeof latest.progress === 'number' ? latest.progress : undefined;

        await updateCourseVideoState(targetPrisma, courseId, {
          status: st.toUpperCase() || 'PROCESSING',
          ...(prog !== undefined ? { progress: prog } : {}),
          ...(latest.error ? { error: latest.error } : {}),
        });

        if (st === 'completed' || st === 'succeeded' || st === 'done') {
          break;
        }
        if (st === 'failed' || st === 'error' || st === 'cancelled') {
          throw new Error(latest.error || `Video generation job ${st}`);
        }
      }

      const finalStatus = String(latest?.status || '').toLowerCase();
      if (finalStatus !== 'completed' && finalStatus !== 'succeeded' && finalStatus !== 'done') {
        throw new Error('Video generation timed out before completion.');
      }

      // Download generated MP4 and SRT per language
      const result = latest.result || {};
      const resultLangs = result.languages || result.outputs || {};
      const videosMap = {};
      const baseVideosDir = getCourseVideosDir(courseId);

      const langsToFetch = Object.keys(resultLangs).length > 0 ? Object.keys(resultLangs) : languages;
      for (const lang of langsToFetch) {
        const langEntry = resultLangs[lang] || {};
        const mp4Name = langEntry.video_filename || langEntry.mp4_filename || 'lesson.mp4';
        const srtName = langEntry.subtitle_filename || langEntry.srt_filename || `${lang}.srt`;
        const langDir = path.join(baseVideosDir, lang);

        const mp4Path = path.join(langDir, mp4Name);
        await downloadOutputFile(jobId, lang, mp4Name, mp4Path);

        let hasSrt = false;
        try {
          const srtPath = path.join(langDir, srtName);
          await downloadOutputFile(jobId, lang, srtName, srtPath);
          const srtRaw = fs.readFileSync(srtPath, 'utf-8');
          fs.writeFileSync(path.join(langDir, `${lang}.vtt`), srtToVtt(srtRaw), 'utf-8');
          hasSrt = true;
        } catch (srtErr) {
          console.warn(`[VideoGen] Subtitle download notice (${courseId}/${lang}):`, srtErr.message);
        }

        videosMap[lang] = {
          language: lang,
          mp4Url: `/api/v1/courses/${courseId}/videos/${lang}/${mp4Name}`,
          srtUrl: hasSrt ? `/api/v1/courses/${courseId}/videos/${lang}/${srtName}` : null,
          vttUrl: hasSrt ? `/api/v1/courses/${courseId}/videos/${lang}/${lang}.vtt` : null,
          filename: mp4Name,
          durationSeconds: langEntry.duration_seconds || langEntry.duration || null,
        };
      }

      const finalState = await updateCourseVideoState(targetPrisma, courseId, {
        status: 'COMPLETED',
        progress: 100,
        error: null,
        videos: videosMap,
        completedAt: new Date().toISOString(),
      });

      // Clean up stateless gateway job after downloading outputs locally
      deleteJob(jobId).catch((delErr) => {
        console.warn(`[VideoGen] Gateway cleanup notice (${jobId}):`, delErr.message);
      });

      return finalState;
    } catch (err) {
      const detailedError =
        err?.response?.data?.detail ||
        err?.response?.data?.error ||
        err?.response?.data?.message ||
        (typeof err?.response?.data === 'string' ? err.response.data : null) ||
        err.message ||
        'Video generation failed.';
      console.error(`[VideoGen] Failed for course ${courseId}:`, detailedError);
      await updateCourseVideoState(targetPrisma, courseId, {
        status: 'FAILED',
        error: String(detailedError),
      }).catch(() => {});
      throw err;
    } finally {
      ACTIVE_POLLS.delete(courseId);
    }
  })();

  ACTIVE_POLLS.set(courseId, runPromise);
  return runPromise;
}

export default {
  checkHealth,
  getSupportedLanguages,
  getAvatars,
  resolveEffectiveLayout,
  createVideoJob,
  getJobStatus,
  downloadOutputFile,
  deleteJob,
  generateAndSyncCourseVideos,
  cancelCoursePoll,
  getCourseVideosDir,
  srtToVtt,
};
