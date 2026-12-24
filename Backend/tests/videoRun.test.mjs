// A whole course run against a fake video engine and a fake database: every lesson gets its video,
// whatever each lesson's own engine job reports.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const jobs = new Map();
const failTitles = new Set();
let submitted = 0;
const server = http.createServer((req, res) => {
  const json = (body) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); };
  if (req.url.endsWith('/languages')) return json({ languages: ['en', 'hi'] });
  if (req.method === 'POST' && req.url.endsWith('/jobs')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const payload = JSON.parse(raw.match(/name="payload_json"\r\n\r\n([\s\S]*?)\r\n--/)[1]);
      const id = `job${submitted += 1}`;
      jobs.set(id, payload);
      json({ job_id: id });
    });
    return undefined;
  }
  if (req.url.includes('/outputs/')) return res.end(req.url.endsWith('.srt') ? '1\n00:00:00,000 --> 00:00:02,000\nHello.\n' : 'mp4');
  const job = jobs.get(req.url.split('/').pop());
  if (req.method === 'DELETE' || !job) return json({});
  if (failTitles.has(job.input.title)) return json({ status: 'failed', progress: 40, error: 'engine error' });
  const outputs = Object.fromEntries(job.languages.map((l) => [l, { video_file: 'lesson.mp4', subtitle_file: `${l}.srt`, duration_sec: 40, scenes: [] }]));
  return json({ status: 'completed', progress: 100, result: { outputs } });
});

let service;
let store;
const home = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'video-run-'));
before(async () => {
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const name of ['SKILLBRIDGE_LLM_GATEWAY_URL', 'LLM_GATEWAY_URL', 'PYTHON_SERVICE_URL']) process.env[name] = url;
  process.env.VIDEO_POLL_INTERVAL_MS = '5';
  await import('dotenv/config');
  const { default: aiConfig } = await import('../config/aiConfig.js');
  aiConfig.video.pollIntervalMs = 5;
  const gateway = await import('../config/gateway.js');
  assert.equal(gateway.getChatGatewayUrl(), url, 'the test must never reach the real engine');
  service = await import('../services/videoGenerationService.js');
  store = await import('../services/videoJobStore.js');
  process.chdir(tmp); // videos are saved under the working directory
});
after(() => {
  process.chdir(home);
  server.close();
  server.closeAllConnections?.();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Just enough of the database: the course's curriculum and the run's status, with the same rule
// as the real heartbeat (a finished run keeps its status and is no longer owned).
function fakeDb(curriculum = {}) {
  const db = {
    curriculum,
    run: 'QUEUED',
    statuses: [],
    course: {
      findUnique: async () => ({ id: 'c1', curriculum: structuredClone(db.curriculum) }),
      update: async ({ data }) => { db.curriculum = structuredClone(data.curriculum); },
    },
    $transaction: (fn) => fn(db),
    $executeRaw: async () => 1,
    $queryRaw: async (sql, ...values) => {
      if (!sql.join('?').includes('RETURNING status')) return [];
      if (!store.TERMINAL_JOB_STATUSES.includes(db.run)) db.run = values[0] || db.run;
      db.statuses.push(db.run);
      return [{ status: db.run, ownerId: store.currentOwnerId() }];
    },
  };
  return db;
}
const beat = { topic_heading: 'T', spoken_narration: 'Wear your helmet on site at all times.', slide_content: { headline: 'H', bullets: ['Helmet'] } };
const lessonsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, number: i + 1, title: `Lesson ${i + 1}`, getBeats: async () => [beat] }));
const made = (db) => db.curriculum.videoGeneration.outputs.map((o) => `${o.lessonId}${o.languageCode}`).sort();

test('a finished engine job ends one lesson, not the whole run', async () => {
  const db = fakeDb();
  await service.generateAndSyncLessonVideos({ targetPrisma: db, courseId: 'c1', lessons: lessonsOf(3), languages: ['en', 'hi'] });
  assert.deepEqual(made(db), ['1en', '1hi', '2en', '2hi', '3en', '3hi']);
  // The other languages show the pictures and clips the base language's job made for that lesson.
  assert.deepEqual([...jobs.values()].map((j) => j.input.visuals_from), [undefined, undefined, undefined, 'job1', 'job2', 'job3']);
  assert.ok(!db.statuses.includes('COMPLETED'));
  assert.equal(db.curriculum.videoGeneration.status, 'COMPLETED');
});

test('a failed lesson is reported and the other lessons are still made', async () => {
  failTitles.add('Lesson 2');
  const db = fakeDb();
  await service.generateAndSyncLessonVideos({ targetPrisma: db, courseId: 'c2', lessons: lessonsOf(3), languages: ['en'] });
  failTitles.clear();
  assert.deepEqual(made(db), ['1en', '3en']);
  assert.deepEqual(db.curriculum.videoGeneration.failedLessons.map((f) => f.lessonId), [2]);
});

test('a run stopped from outside does not stay shown as running', async () => {
  const db = fakeDb();
  const lessons = lessonsOf(3);
  lessons[1].getBeats = async () => { db.run = 'CANCELLED'; return [beat]; };
  await service.generateAndSyncLessonVideos({ targetPrisma: db, courseId: 'c3', lessons, languages: ['en'] });
  assert.equal(db.curriculum.videoGeneration.status, 'CANCELLED');
  assert.ok(!made(db).includes('3en'));
});
