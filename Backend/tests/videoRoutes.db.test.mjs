// Admin video routes and the run store against a real database. Creates one temporary course in
// the default database and deletes it (with its files) afterwards. Runs only with RUN_DB_TESTS=1:
//   RUN_DB_TESTS=1 npm test
import 'dotenv/config';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';

const enabled = process.env.RUN_DB_TESTS === '1';
const opts = { skip: enabled ? false : 'set RUN_DB_TESTS=1 to run the database tests' };

let db; let store; let svc; let server; let base;
const id = `dbtest-${Date.now()}`;
const vid = (lang, lesson) => `${id}__${lang}__${lesson}`;
const output = (lang, lesson) => ({ id: vid(lang, lesson), lessonId: lesson, lessonNumber: lesson === 'L1' ? 1 : 2, languageCode: lang,
  durationSec: 42, hasSubtitles: false, scenes: [{ title: 'Intro', start: 0, end: 20 }], isPublished: true });

before(async () => {
  if (!enabled) return;
  ({ defaultPrisma: db } = await import('../config/prisma.js'));
  store = (await import('../services/videoJobStore.js')).default;
  svc = (await import('../services/videoGenerationService.js')).default;
  const { JWT_SECRET } = await import('../config/jwtConfig.js');
  const videosRoutes = (await import('../routes/videos.js')).default;
  await db.course.create({ data: { id, title: 'DB test', description: 'x', fileName: 'x.pptx', fileText: '', curriculum: {
    lessons: [{ id: 'L1', title: 'One' }, { id: 'L2', title: 'Two' }],
    videoGeneration: { status: 'COMPLETED', error: 'secret /opt/x', outputs: [output('en', 'L1'), output('te', 'L2')] } } } });
  for (const [lang, lesson] of [['en', 'L1'], ['te', 'L2']]) {
    const dir = svc.getLessonVideoDir(id, lang, lesson);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'lesson.mp4'), Buffer.alloc(2048));
  }
  // te/L2: a new video waiting for review; en/L1: a video made before records existed.
  await store.saveOutput(db, { ...output('te', 'L2'), courseId: id, videoUrl: `/api/v1/videos/${vid('te', 'L2')}/stream`, approvalStatus: 'PENDING' });
  const app = express();
  app.use(express.json());
  // The two test logins have no account rows: only the account check is faked.
  const accounts = { admin: { findUnique: async () => ({ id: 'admin-1' }) }, user: { findUnique: async () => ({ status: 'ACTIVE' }), findFirst: async () => null } };
  const dbWithAccounts = new Proxy(db, { get: (target, prop) => accounts[prop] || target[prop] });
  app.use((req, _res, next) => { req.prisma = dbWithAccounts; next(); });
  app.use('/api/v1', videosRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
  globalThis.__tok = (role) => jwt.sign({ id: role === 'ADMIN' ? 'admin-1' : 'stu-1', role }, JWT_SECRET);
});

after(async () => {
  if (!enabled) return;
  server?.close();
  await store.deleteCourseVideoRecords(db, id).catch(() => {});
  await db.course.delete({ where: { id } }).catch(() => {});
  fs.rmSync(path.dirname(svc.getCourseVideosDir(id)), { recursive: true, force: true });
  await db.$disconnect();
});

const call = async (role, method, url, body) => {
  const r = await fetch(base + url, { method, body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: `Bearer ${globalThis.__tok(role)}`, 'Content-Type': 'application/json' } });
  let json = null;
  try { json = await r.json(); } catch { /* video bytes */ }
  return { status: r.status, json };
};

test('dashboard is admin only and lists every video with its review state', opts, async () => {
  assert.equal((await call('STUDENT', 'GET', `/courses/${id}/video-dashboard`)).status, 403);
  const { status, json } = await call('ADMIN', 'GET', `/courses/${id}/video-dashboard`);
  assert.equal(status, 200);
  assert.equal(json.videos.length, 2);
  const older = json.videos.find((v) => v.lessonId === 'L1');
  assert.equal(older.approvalStatus, 'APPROVED');
  assert.equal(older.recorded, false);
  assert.equal(json.videos.find((v) => v.lessonId === 'L2').approvalStatus, 'PENDING');
  assert.equal(typeof json.settings.avatar, 'boolean');
});

test('learners see and stream only approved, published videos', opts, async () => {
  let r = await call('STUDENT', 'GET', `/courses/${id}/videos`);
  assert.deepEqual(r.json.videos.map((v) => v.lessonId), ['L1']);
  assert.ok(!JSON.stringify(r.json.videoGeneration).includes('/opt/x'));
  assert.equal((await call('STUDENT', 'GET', `/videos/${vid('te', 'L2')}/stream`)).status, 404);

  r = await call('ADMIN', 'POST', `/videos/${vid('te', 'L2')}/review`, { action: 'approve' });
  assert.equal(r.json.video.approvalStatus, 'APPROVED');
  assert.equal(r.json.video.approvedBy, 'admin-1');
  assert.equal((await call('STUDENT', 'GET', `/videos/${vid('te', 'L2')}/stream`)).status, 200);

  r = await call('ADMIN', 'POST', `/videos/${vid('en', 'L1')}/review`, { action: 'unpublish' });
  assert.equal(r.json.video.isPublished, false); // older video: its record is created first
  assert.equal((await call('STUDENT', 'GET', `/videos/${vid('en', 'L1')}/stream`)).status, 404);
  assert.deepEqual((await call('STUDENT', 'GET', `/courses/${id}/videos`)).json.videos.map((v) => v.lessonId), ['L2']);

  assert.equal((await call('ADMIN', 'POST', `/videos/${vid('en', 'L1')}/review`, { action: 'publish' })).json.video.isPublished, true);
  r = await call('ADMIN', 'POST', `/videos/${vid('te', 'L2')}/review`, { action: 'reject' });
  assert.equal(r.json.video.approvalStatus, 'REJECTED');
  assert.equal(r.json.video.isPublished, false);
});

test('review input and access are checked', opts, async () => {
  assert.equal((await call('ADMIN', 'POST', `/videos/${vid('en', 'L1')}/review`, { action: 'delete' })).status, 400);
  assert.equal((await call('ADMIN', 'POST', '/videos/missing__en__L1/review', { action: 'approve' })).status, 404);
  assert.equal((await call('STUDENT', 'POST', `/videos/${vid('en', 'L1')}/review`, { action: 'approve' })).status, 403);
  assert.equal((await call('ADMIN', 'POST', `/courses/${id}/videos/retry-failed`)).status, 400);
});

test('cancel stops the run, and a late heartbeat cannot revive it', opts, async () => {
  const claim = await store.claimRun(db, { courseId: id, languages: ['en'], layout: 'slides_with_audio', lessons: [{ id: 'L1', number: 1 }], trigger: 'admin' });
  assert.ok(claim.job?.id);
  assert.equal(await store.heartbeat(db, claim.job.id, { status: 'RUNNING' }), true);
  const r = await call('ADMIN', 'POST', `/courses/${id}/videos/cancel`);
  assert.equal(r.status, 200);
  assert.equal(await store.heartbeat(db, claim.job.id, { status: 'RUNNING' }), false);
  const [row] = await db.$queryRaw`SELECT status FROM "VideoJob" WHERE id = ${claim.job.id}`;
  assert.equal(row.status, 'CANCELLED');
  const course = await db.course.findUnique({ where: { id }, select: { curriculum: true } });
  assert.equal(course.curriculum.videoGeneration.status, 'CANCELLED');
});
