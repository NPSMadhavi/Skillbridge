import axios from 'axios';
import FormData from 'form-data';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { getChatGatewayUrl, getPythonServiceUrl, getGatewayHeaders } from '../config/gateway.js';
import { zipImages } from './courseImages.js';
import aiConfig from '../config/aiConfig.js';
import videoJobStore from './videoJobStore.js';

const ACTIVE_POLLS = new Map();

/** True while this backend process is generating videos for the course. */
export function isCourseVideoRunning(courseId) {
  return ACTIVE_POLLS.has(String(courseId));
}

/** Statuses that mean "a run is in progress" (anything else is finished or never started). */
export const VIDEO_TERMINAL_STATUSES = ['NOT_STARTED', 'COMPLETED', 'FAILED', 'CANCELLED'];

/**
 * The stored run state as the screens need it: running = this process is working on it;
 * active = a run is in progress and running (an in-progress status with running=false was
 * interrupted by a restart); refresh intervals for the screens that poll it.
 */
export function describeVideoGeneration(courseId, videoGeneration, { admin = false } = {}) {
  if (!videoGeneration) return videoGeneration;
  if (!admin) videoGeneration = publicVideoGeneration(videoGeneration);
  const running = isCourseVideoRunning(courseId);
  const status = String(videoGeneration.status || '').toUpperCase();
  const inProgress = Boolean(status) && !VIDEO_TERMINAL_STATUSES.includes(status);
  // pending = videos are still coming: run here, or an in-progress run that was updated recently
  // (interrupted by a restart and about to resume, or run by another backend on the same database).
  // A run silent for longer than the stall timeout is dead and no longer counts.
  const updatedMs = Date.parse(videoGeneration.updatedAt || '') || 0;
  const recentlyUpdated = updatedMs > 0 && Date.now() - updatedMs < aiConfig.video.jobStallMs;
  return {
    ...videoGeneration,
    running,
    active: running && inProgress,
    pending: inProgress && (running || recentlyUpdated),
    playerRefreshMs: aiConfig.video.playerRefreshMs,
  };
}

/**
 * The run state as learners may see it: which lessons/languages failed, but not the engine's
 * reasons or job ids (they can name internal hosts and paths). Admins get the full state.
 */
export function publicVideoGeneration(videoGeneration) {
  if (!videoGeneration || typeof videoGeneration !== 'object') return videoGeneration;
  // outputs: also lists videos awaiting review; learners get theirs from the filtered video list.
  const { error, lastError, currentJobId, jobId, failedLessons, outputs, ...rest } = videoGeneration;
  return {
    ...rest,
    ...(error ? { failed: true } : {}),
    ...(Array.isArray(failedLessons)
      ? { failedLessons: failedLessons.map((f) => ({ lessonId: f?.lessonId, title: f?.title, languages: f?.languages || [] })) }
      : {}),
  };
}

// Engine job statuses (lower case).
const JOB_DONE = new Set(['completed', 'succeeded', 'done']);
const JOB_FAILED = new Set(['failed', 'error', 'cancelled']);

// Lesson runs: each run of a course holds a token; a newer run or a cancel replaces it and the
// older loop stops at its next step. ACTIVE_ENGINE_JOBS is the engine job a run is waiting on.
const RUN_TOKENS = new Map();
const ACTIVE_ENGINE_JOBS = new Map();

/** Stop the course's video run (if any) and cancel the engine job it is waiting on. */
export function cancelCoursePoll(courseId, { engineJobId = null } = {}) {
  if (!courseId) return;
  const key = String(courseId);
  ACTIVE_POLLS.delete(key);
  RUN_TOKENS.delete(key);
  for (const jobId of new Set([ACTIVE_ENGINE_JOBS.get(key), engineJobId].filter(Boolean))) {
    deleteJob(jobId).catch(() => {});
  }
  ACTIVE_ENGINE_JOBS.delete(key);
}

function getVideoBaseUrl() {
  const base = getChatGatewayUrl() || getPythonServiceUrl();
  return `${String(base).replace(/\/+$/, '')}/api/v1/video-generation`;
}

function parseTimestamp(ts) {
  const m = String(ts).trim().match(/(\d+):(\d{2}):(\d{2})[.,](\d{1,3})/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
}

function formatVttTimestamp(sec) {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  return `${h}:${m}:${s}.${String(ms % 1000).padStart(3, '0')}`;
}

/** Split one long caption into short pieces: by sentence, then by words, never over maxChars. */
export function splitCaptionText(text, maxChars = aiConfig.video.captionMaxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  // A full stop ends a sentence only before a word that does not start in lower case or with a
  // digit, so "3.5 m", "e.g. gloves" and "ext. 4021" stay in one caption.
  const sentences = clean.split(/(?<=[.!?।॥]["')\]]*)\s+(?![a-z0-9])/u);
  const pieces = [];
  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;
    if (sentence.length <= maxChars) { pieces.push(sentence); continue; }
    // Long sentence: break at commas/semicolons first, then by words.
    const words = sentence.split(' ');
    const parts = Math.ceil(sentence.length / maxChars);
    const target = Math.ceil(sentence.length / parts);
    let current = '';
    for (const word of words) {
      const trial = current ? `${current} ${word}` : word;
      const atClause = /[,;:]$/.test(current) && current.length >= target * 0.6;
      if (current && (trial.length > maxChars || atClause || current.length >= target)) {
        pieces.push(current);
        current = word;
      } else {
        current = trial;
      }
    }
    if (current) pieces.push(current);
  }
  return pieces;
}

/**
 * SRT -> WebVTT. Captions keep the engine's times, which come from the recorded voice. Only a caption
 * too long to read at once (older videos: one per scene) is split, timed by its share of characters.
 */
export function srtToVtt(srtContent = '') {
  const blocks = String(srtContent || '').replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeIdx = lines.findIndex((l) => l.includes('-->'));
    if (timeIdx < 0) continue;
    const [startRaw, endRaw] = lines[timeIdx].split('-->');
    const start = parseTimestamp(startRaw);
    const end = parseTimestamp(endRaw);
    const text = lines.slice(timeIdx + 1).join(' ').trim();
    if (start == null || end == null || !text) continue;
    const pieces = text.length <= aiConfig.video.captionMaxChars ? [text] : splitCaptionText(text);
    const totalChars = pieces.reduce((n, p) => n + p.length, 0) || 1;
    let t = start;
    pieces.forEach((piece, i) => {
      const pieceEnd = i === pieces.length - 1 ? end : t + (end - start) * (piece.length / totalChars);
      cues.push(`${formatVttTimestamp(t)} --> ${formatVttTimestamp(pieceEnd)}\n${piece}`);
      t = pieceEnd;
    });
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

export function getCourseVideosDir(courseId) {
  return path.join(process.cwd(), 'uploads', 'courses', String(courseId), 'videos');
}

export async function checkHealth() {
  const res = await axios.get(`${getVideoBaseUrl()}/health`, {
    headers: getGatewayHeaders(),
    timeout: aiConfig.video.requestTimeoutMs,
  });
  return res.data;
}

export async function getSupportedLanguages() {
  try {
    const res = await axios.get(`${getVideoBaseUrl()}/languages`, {
      headers: getGatewayHeaders(),
      timeout: aiConfig.video.requestTimeoutMs,
    });
    const list = res.data?.languages || res.data;
    // The engine may answer with codes or with { code, name } objects.
    const codes = (Array.isArray(list) ? list : [])
      .map((l) => String(typeof l === 'string' ? l : l?.code || '').trim().toLowerCase())
      .filter(Boolean);
    return codes.length > 0 ? codes : aiConfig.video.languages;
  } catch {
    return aiConfig.video.languages;
  }
}

export async function createVideoJob({
  filePath = null,
  fileName = '',
  title = '',
  text = '',
  languages = aiConfig.video.languages,
  layout = aiConfig.video.layout,
  resolution = aiConfig.video.resolution,
  fps = aiConfig.video.fps,
  generateSubtitles = true,
  generateSceneVideos = true,
  scenes = null,
  images = [],
  visualsFrom = null,
  voiceGender = aiConfig.video.voiceGender,
} = {}) {
  const hasScenes = Array.isArray(scenes) && scenes.length > 0;
  const textLength = String(text || '').trim().length;
  const wantFile = aiConfig.video.sendSourceFile || textLength < aiConfig.video.minTextChars;
  const hasFile = Boolean(wantFile && filePath && fs.existsSync(filePath));
  const payload = {
    input: {
      type: hasFile ? 'document' : (hasScenes ? 'scenes' : 'text'),
      title: String(title || 'Course Lesson').trim(),
      // Language the scenes are written in: the engine translates from it, not from English.
      language: aiConfig.lecture.baseLanguage,
      text: String(text || '').slice(0, aiConfig.video.maxTextChars),
      ...(hasScenes ? { scenes } : {}),
      // Job that already made this lesson's pictures and clips: other languages show the same ones.
      ...(hasScenes && visualsFrom ? { visuals_from: visualsFrom } : {}),
      ...(hasScenes && images.length ? { images: images.map(({ id, fileName: file, shows }) => ({ id, file, shows })) } : {}),
    },
    languages: Array.isArray(languages) && languages.length > 0 ? languages : aiConfig.video.languages,
    voice: { gender: voiceGender === 'male' ? 'male' : 'female' },
    video: { resolution, fps, layout, format: 'mp4' },
    ...(layout !== 'slides_with_audio' ? { avatar: { profile: aiConfig.video.avatar.profile } } : {}),
    options: {
      generate_subtitles: Boolean(generateSubtitles),
      generate_scene_videos: Boolean(generateSceneVideos),
    },
  };

  const form = new FormData();
  form.append('payload_json', JSON.stringify(payload));
  if (hasScenes && images.length) {
    form.append('file', zipImages(images), 'lesson-images.zip');
  } else if (hasFile) {
    form.append('file', fs.createReadStream(filePath), path.basename(fileName || filePath));
  }

  const res = await axios.post(`${getVideoBaseUrl()}/jobs`, form, {
    headers: { ...form.getHeaders(), ...getGatewayHeaders() },
    timeout: aiConfig.video.submitTimeoutMs,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });
  return res.data;
}

/** Engine briefly unreachable (restart, gateway reconnect): worth waiting and trying again. */
function isTransientEngineError(err) {
  const status = err?.response?.status;
  if (status === 502 || status === 503 || status === 504) return true;
  if (!err?.response && (err?.code || /ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(err?.message || ''))) return true;
  return false;
}

/**
 * For a job submit: only errors where the engine surely did NOT receive the job. After a timeout
 * or a dropped connection the job may already be queued, and a retry would render the lesson twice.
 */
function isUndeliveredEngineError(err) {
  const status = err?.response?.status;
  if (status === 502 || status === 503) return true;
  return !err?.response && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(err?.code);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withEngineRetry(fn, {
  attempts = aiConfig.video.retryAttempts,
  delayMs = aiConfig.video.retryDelayMs,
  label = 'video engine call',
  retryable = isTransientEngineError,
} = {}) {
  for (let i = 1; ; i += 1) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !retryable(err)) throw err;
      console.warn(`[VideoGen] ${label} failed (${err?.response?.status || err.code || err.message}); retry ${i}/${attempts - 1} in ${delayMs / 1000}s`);
      await sleep(delayMs);
    }
  }
}

export async function getJobStatus(jobId) {
  const res = await axios.get(`${getVideoBaseUrl()}/jobs/${encodeURIComponent(jobId)}`, {
    headers: getGatewayHeaders(),
    timeout: aiConfig.video.requestTimeoutMs,
  });
  return res.data;
}

export async function downloadOutputFile(jobId, language, filename, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const url = `${getVideoBaseUrl()}/outputs/${encodeURIComponent(jobId)}/${encodeURIComponent(language)}/${encodeURIComponent(filename)}`;
  const res = await axios.get(url, {
    headers: getGatewayHeaders({ Accept: '*/*' }),
    responseType: 'stream',
    timeout: aiConfig.video.downloadTimeoutMs,
  });
  // Written next to the old file and swapped in when complete: a learner may be watching the old one,
  // and a restart in the middle must not leave half a video behind.
  const partPath = `${destPath}.part`;
  try {
    await pipeline(res.data, fs.createWriteStream(partPath));
    fs.renameSync(partPath, destPath);
  } catch (err) {
    fs.rmSync(partPath, { force: true });
    throw err;
  }
  return destPath;
}

export async function deleteJob(jobId) {
  const res = await axios.delete(`${getVideoBaseUrl()}/jobs/${encodeURIComponent(jobId)}`, {
    headers: getGatewayHeaders(),
    timeout: aiConfig.video.requestTimeoutMs,
  });
  return res.data;
}

export async function updateCourseVideoState(targetPrisma, courseId, patch) {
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

// ---------------------------------------------------------------------------
// Lesson videos: one MP4 per lesson per language, built from the lesson's beats, so each
// video is exactly as long as that lesson's narration.
// ---------------------------------------------------------------------------

function safeSegment(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'lesson';
}

export function getLessonVideoDir(courseId, language, lessonId) {
  return path.join(getCourseVideosDir(courseId), safeSegment(language), 'lessons', safeSegment(lessonId));
}

/**
 * Lectures written before the videos stopped asking questions end each beat with its
 * `check_question`: the voice must not say it. The model did not always repeat it word for word.
 */
function withoutCheckQuestion(narration, question) {
  if (!question) return narration;
  const kept = narration.endsWith(question)
    ? narration.slice(0, -question.length)
    : narration.replace(/(?<=[.!?।]["'”’]?\s|[。！？])[^.!?।。！？]*[?？]["'”’]?$/u, '');
  return kept.trim() || narration;
}

/** Turn lecture beats into video scenes. */
export function beatsToScenes(beats = []) {
  const { sceneMinSec, sceneMaxSec, sceneDefaultSec } = aiConfig.video;
  return (beats || [])
    .map((b, beatIndex) => ({ b, beatIndex }))
    .filter(({ b }) => String(b?.spoken_narration || '').trim())
    .map(({ b, beatIndex }, i) => {
      const narration = withoutCheckQuestion(String(b.spoken_narration).trim(), String(b.check_question || '').trim());
      const slide = b.slide_content || {};
      return {
        sceneNumber: i + 1,
        lessonTitle: String(b.topic_heading || `Part ${i + 1}`).trim(),
        headline: String(slide.headline || b.topic_heading || '').trim(),
        bullets: (Array.isArray(slide.bullets) ? slide.bullets : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 4),
        narration,
        // Ties the part back to its beat even when a beat without narration was skipped.
        beatIndex,
        slideNumber: 1,
        visualType: 'slide',
        durationTarget: Math.max(sceneMinSec, Math.min(sceneMaxSec, Math.round(Number(b.duration_estimate_sec) || sceneDefaultSec))),
      };
    });
}

/**
 * Poll a job until it finishes. Time spent waiting in the engine's queue (behind other courses'
 * lessons: the worker renders one job at a time) is bounded by queueTimeoutMs and does not count
 * towards the stall or run timeouts, which start when the job begins running.
 */
async function waitForJob(jobId, { onProgress, isCancelled } = {}) {
  const queuedSince = Date.now();
  let runningSince = null;
  let lastState = '';
  let lastChange = Date.now();
  for (;;) {
    await sleep(aiConfig.video.pollIntervalMs);
    if (isCancelled?.()) return null;
    // Status reads get a few more retries than submits: losing a running job is costlier.
    const latest = await withEngineRetry(() => getJobStatus(jobId), {
      attempts: aiConfig.video.retryAttempts + 3,
      label: `status of job ${jobId}`,
    });
    const st = String(latest.status || '').toLowerCase();
    if (st === 'queued') {
      if (Date.now() - queuedSince > aiConfig.video.queueTimeoutMs) {
        deleteJob(jobId).catch(() => {});
        throw new Error(`Video job waited in the engine queue for over ${Math.round(aiConfig.video.queueTimeoutMs / 60000)} min and was cancelled`);
      }
      await onProgress?.(st, typeof latest.progress === 'number' ? latest.progress : null);
      continue;
    }
    if (runningSince == null) { runningSince = Date.now(); lastChange = runningSince; }
    if (Date.now() - runningSince > aiConfig.video.jobTimeoutMs) {
      deleteJob(jobId).catch(() => {});
      throw new Error('Video generation timed out before completion.');
    }
    // A job nobody is running (engine worker restarted mid-job) keeps its last status forever.
    const state = `${st}|${latest.progress ?? ''}`;
    if (state !== lastState) { lastState = state; lastChange = Date.now(); }
    if (!JOB_DONE.has(st) && Date.now() - lastChange > aiConfig.video.jobStallMs) {
      deleteJob(jobId).catch(() => {});
      throw new Error(`Video job made no progress for ${Math.round(aiConfig.video.jobStallMs / 60000)} min (stuck at "${st}") and was cancelled`);
    }
    await onProgress?.(st, typeof latest.progress === 'number' ? latest.progress : null);
    if (JOB_DONE.has(st)) return latest;
    if (JOB_FAILED.has(st)) {
      throw new Error(latest.error || `Video generation job ${st}`);
    }
  }
}

/**
 * Status of the whole run while one lesson's engine job reports `engineStatus`. A finished or
 * failed job ends that lesson only: writing its status on the run would mark the course finished
 * after the first lesson and stop the rest.
 */
export function runStatusFromEngine(engineStatus) {
  const st = String(engineStatus || '').split(':')[0].toLowerCase();
  if (!st || JOB_DONE.has(st) || JOB_FAILED.has(st)) return 'PROCESSING';
  return st.toUpperCase();
}

/**
 * Generate one video per lesson (sequentially: the server renders one job at a time).
 * lessons: [{ id, title, number, getBeats: async () => beats[] | null, getImages?: async (beats) => images[] }]
 * Each finished lesson is published right away, so students see videos as they become ready.
 */
export async function generateAndSyncLessonVideos({
  targetPrisma,
  courseId,
  lessons = [],
  languages = aiConfig.video.languages,
  layout = aiConfig.video.layout,
  voiceGender = aiConfig.video.voiceGender,
  skipExisting = false,
  trigger = 'admin',
}) {
  const key = String(courseId);
  if (ACTIVE_POLLS.has(key)) return ACTIVE_POLLS.get(key);
  const runToken = Symbol(key);
  RUN_TOKENS.set(key, runToken);
  // Stopped here (cancel / newer run in this process), or in the database (admin cancel from any
  // backend, or another backend took the course over): the run stops at its next step.
  let lostOwnership = false;
  const isCancelled = () => RUN_TOKENS.get(key) !== runToken || lostOwnership;

  // Durable record of the run (VideoJob / VideoJobTask). Its failures never stop the run: a
  // tenant database without the tables still gets its videos.
  let dbJob = null;
  let runFinished = false;
  const track = (label, fn) => (dbJob
    ? fn().catch((err) => { console.warn(`[VideoGen] Run record (${label}) not updated:`, err.message); })
    : Promise.resolve());
  const stillOwned = async (patch) => {
    if (!dbJob) return true;
    try {
      const owned = await videoJobStore.heartbeat(targetPrisma, dbJob.id, patch);
      if (!owned) lostOwnership = true;
      return owned;
    } catch (err) {
      console.warn('[VideoGen] Run heartbeat not saved:', err.message);
      return true;
    }
  };

  const runPromise = (async () => {
    // Only languages the engine can make: one unknown code would fail every lesson's job.
    const supported = await getSupportedLanguages();
    const skipped = languages.filter((l) => !supported.includes(String(l).toLowerCase()));
    languages = languages.filter((l) => supported.includes(String(l).toLowerCase()));
    if (skipped.length) console.warn(`[VideoGen] Skipping languages the video engine does not support: ${skipped.join(', ')}`);
    if (!languages.length) {
      await updateCourseVideoState(targetPrisma, courseId, { status: 'FAILED', error: `No supported video language in: ${skipped.join(', ')}` });
      return null;
    }
    // Claim the course: one live run per course across every backend using this database.
    try {
      const claim = await videoJobStore.claimRun(targetPrisma, {
        courseId: key,
        languages,
        layout,
        lessons: lessons.map((l) => ({ id: l.id, number: l.number })),
        trigger,
      });
      if (claim.conflict) {
        console.warn(`[VideoGen] Course ${courseId} is already being generated by ${claim.conflict.ownerId} (job ${claim.conflict.jobId}); not starting a second run.`);
        runFinished = true;
        return null;
      }
      dbJob = claim.job;
    } catch (err) {
      console.warn('[VideoGen] Run record unavailable, continuing without it:', err.message);
    }
    // (Claimed above, so this is never another backend's live job.) A job left on the engine by an interrupted run (backend restart) would still render for
    // minutes and hold up the queue: cancel it before starting.
    try {
      const prev = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { curriculum: true } });
      const prevCurr = typeof prev?.curriculum === 'string' ? JSON.parse(prev.curriculum) : (prev?.curriculum || {});
      const staleJobId = prevCurr.videoGeneration?.currentJobId;
      if (staleJobId) await deleteJob(staleJobId).catch(() => {});
      if (!prev) return null; // course deleted meanwhile
    } catch (_) {}
    // Two passes: every lesson in the first language (the base one), then the other languages.
    // A full lesson in all languages takes many minutes; this way every lesson is watchable soon
    // (the player falls back to the base language) instead of lesson N waiting for N-1 x languages.
    const base = String(aiConfig.lecture.baseLanguage || '').toLowerCase();
    const first = languages.find((l) => String(l).toLowerCase() === base) || languages[0];
    const passes = [[first], languages.filter((l) => l !== first)].filter((p) => p.length);
    const total = Math.max(1, lessons.length * passes.length);
    const failures = [];
    let done = 0;
    let succeeded = 0;

    await updateCourseVideoState(targetPrisma, courseId, {
      mode: 'lessons',
      status: 'QUEUED',
      progress: 0,
      languages,
      requestedLayout: layout,
      error: null,
      lessonsTotal: lessons.length,
      lessonsDone: 0,
    });

    // shortcut: kept in memory, so languages made after a restart film the lesson again.
    const visualsJob = new Map();
    for (const [passIdx, passLangs] of passes.entries()) {
    let passDone = 0;
    for (const lesson of lessons) {
      if (isCancelled()) return null;
      const lessonLabel = `${courseId}/lesson ${lesson.id}`;
      let jobLangs = passLangs;
      try {
        // Resuming: skip languages this lesson already has.
        if (skipExisting) {
          const cur = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { curriculum: true } });
          const c = typeof cur?.curriculum === 'string' ? JSON.parse(cur.curriculum) : (cur?.curriculum || {});
          const outs = Array.isArray(c.videoGeneration?.outputs) ? c.videoGeneration.outputs : [];
          jobLangs = passLangs.filter((lang) => !outs.some((o) => String(o.lessonId) === String(lesson.id)
            && String(o.languageCode || o.language).toLowerCase() === String(lang).toLowerCase()));
        }
        for (const lang of passLangs.filter((l) => !jobLangs.includes(l))) {
          await track('skip', () => videoJobStore.finishTask(targetPrisma, dbJob.id, lesson.id, lang, { status: 'SKIPPED' }));
        }
        if (!jobLangs.length) {
          done += 1; passDone += 1; succeeded += 1;
          await updateCourseVideoState(targetPrisma, courseId, { lessonsDone: passDone, progress: Math.round((done / total) * 100) });
          continue;
        }
        await updateCourseVideoState(targetPrisma, courseId, {
          status: 'GENERATING_SCRIPT',
          currentLessonId: lesson.id,
          currentLessonTitle: lesson.title,
          pass: passIdx + 1,
          passesTotal: passes.length,
          passLanguages: jobLangs,
          lessonsDone: passDone,
          progress: Math.round((done / total) * 100),
        });
        if (!(await stillOwned({ status: 'GENERATING_SCRIPT', progress: (done / total) * 100, currentLessonId: lesson.id }))) return null;
        const beats = await lesson.getBeats();
        const scenes = beatsToScenes(beats || []);
        if (!scenes.length) throw new Error('No lecture beats for this lesson');
        let images = [];
        try {
          images = (await lesson.getImages?.(beats)) || [];
        } catch (err) { // the video is still made, with drawings only
          console.warn(`[VideoGen] ${lessonLabel}: pictures of the course file not used: ${err.message}`);
        }

        // The narration also goes as text, for engines that require a text input next to the scenes.
        const job = await withEngineRetry(() => createVideoJob({
          title: lesson.title,
          text: scenes.map((sc) => sc.narration).join('\n\n'),
          scenes,
          images,
          visualsFrom: visualsJob.get(lesson.id),
          languages: jobLangs,
          layout,
          voiceGender,
        }), { label: `video job for lesson ${lesson.id}`, retryable: isUndeliveredEngineError });
        const jobId = job.job_id;
        ACTIVE_ENGINE_JOBS.set(key, jobId);
        await updateCourseVideoState(targetPrisma, courseId, { currentJobId: jobId });
        await track('start tasks', () => videoJobStore.startTasks(targetPrisma, dbJob.id, lesson.id, jobLangs, jobId));
        if (isCancelled()) { deleteJob(jobId).catch(() => {}); return null; }
        const latest = await waitForJob(jobId, {
          isCancelled,
          onProgress: async (st, prog) => {
            const status = runStatusFromEngine(st);
            const progress = Math.round(((done + (prog || 0) / 100) / total) * 100);
            await updateCourseVideoState(targetPrisma, courseId, {
              status,
              stageLanguage: st.includes(':') ? st.split(':')[1] : null,
              progress,
            });
            await stillOwned({ status, progress, engineJobId: jobId });
          },
        });
        if (!latest) { deleteJob(jobId).catch(() => {}); return null; }
        ACTIVE_ENGINE_JOBS.delete(key);
        if (!visualsJob.has(lesson.id)) visualsJob.set(lesson.id, jobId);

        const resultLangs = latest.result?.outputs || {};
        const avatarInfo = latest.result?.avatar;
        if (avatarInfo?.requested && !avatarInfo.used) {
          console.warn(`[VideoGen] ${lessonLabel}: rendered without the avatar (${avatarInfo.note || 'not available'}).`);
        }
        const clips = latest.result?.clips;
        if (clips?.made < clips?.wanted) {
          console.warn(`[VideoGen] ${lessonLabel}: only ${clips.made} of ${clips.wanted} film clips were made; pictures are shown for the rest.`);
        }
        const photos = latest.result?.photos;
        if (photos?.made < photos?.wanted) {
          console.warn(`[VideoGen] ${lessonLabel}: only ${photos.made} of ${photos.wanted} realistic pictures were made; key phrases are shown for the rest.`);
        }
        const newOutputs = [];
        for (const [lang, entry] of Object.entries(resultLangs)) {
          const dir = getLessonVideoDir(courseId, lang, lesson.id);
          await downloadOutputFile(jobId, lang, entry.video_file || 'lesson.mp4', path.join(dir, 'lesson.mp4'));
          let hasSubtitles = false;
          try {
            const srtPath = path.join(dir, `${lang}.srt`);
            await downloadOutputFile(jobId, lang, entry.subtitle_file || `${lang}.srt`, srtPath);
            fs.writeFileSync(path.join(dir, `${lang}.vtt`), srtToVtt(fs.readFileSync(srtPath, 'utf-8')), 'utf-8');
            hasSubtitles = true;
          } catch (srtErr) {
            console.warn(`[VideoGen] Subtitle download notice (${lessonLabel}/${lang}):`, srtErr.message);
          }
          newOutputs.push({
            id: `${courseId}__${lang}__${lesson.id}`,
            lessonId: lesson.id,
            lessonNumber: lesson.number,
            languageCode: lang,
            durationSec: entry.duration_sec || null,
            hasSubtitles,
            // What the engine's final check measured, and whether the presenter avatar is in it.
            resolution: entry.validation?.resolution || null,
            avatar: Boolean(latest.result?.avatar?.used),
            // Part i of the video = scene i sent (beats without narration were skipped).
            scenes: (entry.scenes || []).map((sc, i) => {
              const sent = scenes[i] || {};
              return {
                beatIndex: sent.beatIndex ?? i,
                // Title in the video's language (older engines: the base-language one).
                title: String(sc.title || sent.headline || sent.lessonTitle || '').trim(),
                start: sc.start_sec,
                end: sc.end_sec,
              };
            }),
            isPublished: true,
            createdAt: new Date().toISOString(),
          });
        }
        deleteJob(jobId).catch(() => {});

        // Per-language result: a language the engine could not make fails on its own, with the
        // engine's reason, instead of disappearing silently.
        const engineFailures = latest.result?.failed_languages || {};
        for (const lang of jobLangs) {
          const made = newOutputs.find((o) => o.languageCode === lang);
          if (made) {
            await track('task done', () => videoJobStore.finishTask(targetPrisma, dbJob.id, lesson.id, lang, { status: 'COMPLETED', durationSec: made.durationSec }));
            await track('output', () => videoJobStore.saveOutput(targetPrisma, {
              ...made,
              courseId: key,
              projectId: dbJob.projectId,
              jobId: dbJob.id,
              videoUrl: `/api/v1/videos/${made.id}/stream`,
              subtitleUrl: made.hasSubtitles ? `/api/v1/videos/${made.id}/subtitles` : null,
              filePath: path.join(getLessonVideoDir(courseId, lang, lesson.id), 'lesson.mp4'),
            }));
          } else {
            const reason = String(engineFailures[lang] || 'The video engine returned no video for this language.');
            failures.push({ lessonId: lesson.id, title: lesson.title, languages: [lang], error: reason.slice(0, 300) });
            console.warn(`[VideoGen] Lesson video failed (${lessonLabel}, ${lang}):`, reason);
            await track('task failed', () => videoJobStore.finishTask(targetPrisma, dbJob.id, lesson.id, lang, { status: 'FAILED', error: reason }));
          }
        }

        // Publish this lesson's videos now (replacing older ones for the same lesson + language).
        const existing = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { curriculum: true } });
        const curr = typeof existing?.curriculum === 'string' ? JSON.parse(existing.curriculum) : (existing?.curriculum || {});
        const kept = (curr.videoGeneration?.outputs || []).filter((o) =>
          !newOutputs.some((n) => String(n.lessonId) === String(o.lessonId) && n.languageCode === (o.languageCode || o.language)));
        done += 1; passDone += 1; succeeded += 1;
        await updateCourseVideoState(targetPrisma, courseId, {
          outputs: [...kept, ...newOutputs],
          lessonsDone: passDone,
          progress: Math.round((done / total) * 100),
          ...(failures.length ? { failedLessons: failures } : {}),
        });
        console.log(`[VideoGen] Lesson video ready: ${lessonLabel} (${newOutputs.map((o) => o.languageCode).join(', ')})`);
      } catch (err) {
        if (isCancelled()) return null;
        // The course was deleted while this lesson rendered: stop instead of starting the next lessons.
        const stillThere = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { id: true } }).catch(() => null);
        if (!stillThere) return null;
        done += 1; passDone += 1;
        const reason = err?.response?.data?.detail || err?.response?.data?.error || err.message;
        failures.push({ lessonId: lesson.id, title: lesson.title, languages: jobLangs, error: String(reason).slice(0, 300) });
        console.warn(`[VideoGen] Lesson video failed (${lessonLabel}, ${jobLangs.join(',')}):`, reason);
        for (const lang of jobLangs) {
          await track('task failed', () => videoJobStore.finishTask(targetPrisma, dbJob.id, lesson.id, lang, { status: 'FAILED', error: reason }));
        }
        await updateCourseVideoState(targetPrisma, courseId, { failedLessons: failures, lessonsDone: passDone }).catch(() => {});
      }
    }
    }

    const allFailed = succeeded === 0 && lessons.length > 0;
    runFinished = true;
    await track('finish', () => videoJobStore.finishRun(targetPrisma, dbJob.id, allFailed ? 'FAILED' : 'COMPLETED',
      allFailed ? (failures[0]?.error || 'Video generation failed.') : (failures.length ? `${failures.length} lesson video(s) failed` : null)));
    return updateCourseVideoState(targetPrisma, courseId, {
      currentJobId: null,
      status: allFailed ? 'FAILED' : 'COMPLETED',
      progress: 100,
      currentLessonId: null,
      currentLessonTitle: null,
      pass: null,
      passLanguages: null,
      error: allFailed ? (failures[0]?.error || 'Video generation failed.') : null,
      failedLessons: failures,
      completedAt: new Date().toISOString(),
    });
  })().then(async (result) => {
    // Stopped early (cancelled, taken over, course deleted): close the run record.
    if (!runFinished) {
      await track('stop', () => videoJobStore.finishRun(targetPrisma, dbJob.id, 'CANCELLED',
        lostOwnership ? 'Stopped: cancelled or taken over by another run' : 'Stopped'));
      // The course must not keep showing a running state with nothing behind it. A newer run (here
      // or on another backend) writes its own state, so leave that alone.
      const newerHere = RUN_TOKENS.has(key) && RUN_TOKENS.get(key) !== runToken;
      const elsewhere = newerHere || await videoJobStore.liveRunElsewhere(targetPrisma, key).catch(() => null);
      if (!elsewhere) {
        const row = await targetPrisma.course.findUnique({ where: { id: courseId }, select: { curriculum: true } }).catch(() => null);
        const c = typeof row?.curriculum === 'string' ? JSON.parse(row.curriculum) : (row?.curriculum || {});
        const shown = String(c.videoGeneration?.status || '').toUpperCase();
        if (shown && !VIDEO_TERMINAL_STATUSES.includes(shown)) {
          await updateCourseVideoState(targetPrisma, courseId, {
            status: 'CANCELLED', currentJobId: null, currentLessonId: null, currentLessonTitle: null,
          }).catch((err) => console.warn('[VideoGen] Stopped state not saved:', err.message));
        }
      }
    }
    return result;
  }, async (err) => {
    if (!runFinished) await track('error', () => videoJobStore.finishRun(targetPrisma, dbJob.id, 'FAILED', err?.message || String(err)));
    throw err;
  }).finally(() => {
    if (RUN_TOKENS.get(key) === runToken) {
      ACTIVE_POLLS.delete(key);
      RUN_TOKENS.delete(key);
      ACTIVE_ENGINE_JOBS.delete(key);
    }
  });

  ACTIVE_POLLS.set(key, runPromise);
  return runPromise;
}

export default {
  isCourseVideoRunning,
  describeVideoGeneration,
  publicVideoGeneration,
  updateCourseVideoState,
  checkHealth,
  getSupportedLanguages,
  createVideoJob,
  getJobStatus,
  downloadOutputFile,
  deleteJob,
  generateAndSyncLessonVideos,
  getLessonVideoDir,
  beatsToScenes,
  cancelCoursePoll,
  getCourseVideosDir,
  srtToVtt,
};
