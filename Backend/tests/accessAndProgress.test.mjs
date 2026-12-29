// Face login, speech and video access, lesson progress, quiz saving and course assignments, with a
// fake company database behind the real routes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const home = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'access-'));
const TEXT = 'Check the tyres, the brakes and the lights every morning before the truck leaves the yard.';
const QUIZ = ['a', 'b', 'c', 'd', 'e'].map((n) => ({ question: `Question ${n}?`, options: [`right ${n}`, `wrong ${n}`], answerIndex: 0 }));
const course = {
  id: 'c1', title: 'Driving', fileText: TEXT, fileName: 'a.pdf', description: 'x',
  curriculum: {
    lessons: [['1', 'A'], ['2', 'A'], ['3', 'B']].map(([id, moduleTitle]) => ({
      id: Number(id), title: `Lesson ${id}`, moduleTitle, sourceSections: [{ number: 1, title: 'Part', text: `${TEXT} ${id}` }],
    })),
  },
};
const user = { id: 'u1', fullName: 'Asha', email: 'u1@acme.com', finNumber: 'G1234567X', status: 'ACTIVE', role: 'STUDENT', faceEmbedding: 'FACE-1' };
let progress; let assignedTo; let assignments; let writes = 0;
const db = {
  course: { findUnique: async ({ where }) => (where.id === 'c1' ? structuredClone(course) : null) },
  user: {
    findUnique: async ({ where }) => (where.id === user.id ? { ...user } : where.id === 'u2' ? { status: 'ACTIVE' } : null),
    findMany: async () => [{ id: user.id, faceEmbedding: user.faceEmbedding }],
    findFirst: async () => null,
  },
  admin: { findUnique: async () => null },
  userCourseAssignment: { count: async () => 1, findFirst: async ({ where }) => (where.userId.in.includes(assignedTo) ? {} : null) },
  courseProgress: {
    findFirst: async () => progress,
    upsert: async ({ update }) => (progress = { ...progress, ...update }),
  },
  $queryRaw: async () => [], $executeRaw: async () => 0, $queryRawUnsafe: async () => [],
};
let server; let base; let token; let aiService; let python; let userController; let masterPrisma; let tenantStorage;

before(async () => {
  // Nothing here may reach a real database, mailbox or AI service, whatever .env says.
  for (const name of ['DATABASE_URL', 'MASTER_DATABASE_URL']) process.env[name] = 'postgresql://test:test@127.0.0.1:1/none';
  for (const name of ['SKILLBRIDGE_LLM_GATEWAY_URL', 'LLM_GATEWAY_URL', 'PYTHON_SERVICE_URL']) process.env[name] = 'http://127.0.0.1:1';
  process.env.SMTP_HOST = '';
  process.env.UPLOAD_DOCUMENT_MAX_MB = '1';
  await import('dotenv/config');
  const { default: express } = await import('express');
  const { default: jwt } = await import('jsonwebtoken');
  const { JWT_SECRET } = await import('../config/jwtConfig.js');
  const { tenantService } = await import('../services/tenantService.js');
  const { resolveTenant } = await import('../middleware/tenantMiddleware.js');
  ({ default: aiService } = await import('../services/aiService.js'));
  ({ default: python } = await import('../services/pythonService.js'));
  ({ default: masterPrisma } = await import('../config/masterPrisma.js'));
  ({ tenantStorage } = await import('../config/prisma.js'));
  userController = await import('../controllers/admin/userController.js');
  tenantService.getTenantClient = async () => db;
  Object.defineProperty(masterPrisma, 'company', { configurable: true, value: { findMany: async () => [], findUnique: async () => null } });
  token = (id = 'u1') => jwt.sign({ id, role: 'STUDENT', tenantCode: 'acme' }, JWT_SECRET);

  const app = express();
  app.use(express.json());
  for (const [url, file] of [['/courses', 'courses'], ['/', 'videos'], ['/tts', 'tts'], ['/voice', 'voiceRoutes'], ['/auth', 'auth']]) {
    app.use(url, resolveTenant, (await import(`../routes/${file}.js`)).default);
  }
  process.chdir(tmp);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server?.close();
  server?.closeAllConnections?.();
  process.chdir(home);
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { progress = null; assignedTo = 'u1'; writes = 0; });

const call = async (method, url, body, bearer = token()) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: res.status, json };
};
const save = async (body) => (await call('POST', '/courses/c1/progress', body)).json;

test('speech and voice answers need a login', async () => {
  assert.equal((await call('GET', '/tts/voices', null, null)).status, 401);
  assert.equal((await call('POST', '/tts/ssml', { text: 'hello' }, null)).status, 401);
  assert.equal((await call('POST', '/voice/ask', { question: 'hi' }, null)).status, 401);
  assert.equal((await call('GET', `/tts/voices?token=${token()}`, null, null)).status, 200, 'an audio link with a token');
});

test('videos and subtitles only open for learners of the course', async () => {
  const dir = path.join('uploads', 'courses', 'c1', 'videos', 'en');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lesson.mp4'), 'mp4');
  fs.writeFileSync(path.join(dir, 'en.vtt'), 'WEBVTT');
  const statuses = async () => [
    (await call('GET', '/courses/c1/videos')).status,
    (await call('GET', '/videos/c1__en/stream')).status,
    (await call('GET', '/videos/c1__en/subtitles')).status,
  ];
  assert.deepEqual(await statuses(), [200, 200, 200]);
  assignedTo = 'someone-else';
  assert.deepEqual(await statuses(), [403, 404, 404]);
});

test('a video made again gets a new link, and the old link never serves the new file', async () => {
  const dir = path.join('uploads', 'courses', 'c1', 'videos', 'en');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'lesson.mp4');
  const link = async () => (await call('GET', '/courses/c1/videos')).json.videos[0].videoUrl.replace('/api/v1', '');
  const part = (url) => fetch(base + url, { headers: { Authorization: `Bearer ${token()}`, Range: 'bytes=2-' } });
  fs.writeFileSync(file, 'first');
  fs.utimesSync(file, 1000, 1000);
  const old = await link();
  const res = await part(old);
  assert.deepEqual([res.status, res.headers.get('content-range'), res.headers.get('content-type'), await res.text()], [206, 'bytes 2-4/5', 'video/mp4', 'rst']);
  fs.writeFileSync(file, 'second');
  assert.equal((await part(old)).status, 404);
  assert.notEqual(await link(), old);
  assert.equal(await (await part(await link())).text(), 'cond');
  assert.equal((await part('/videos/c1__en/stream')).headers.get('cache-control'), 'private, no-cache');
});

test('face login needs only the face, and finds the person in their own company first', async (t) => {
  const { tenantService } = await import('../services/tenantService.js');
  const other = { ...user, id: 'u9', email: 'u9@beta.com', faceEmbedding: 'FACE-9' };
  const beta = { user: { findMany: async () => [other], findUnique: async ({ where }) => (where.id === 'u9' ? other : null) } };
  t.mock.method(tenantService, 'getTenantClient', async (code) => {
    if (code === 'down') throw new Error('database is unreachable');
    return code === 'beta' ? beta : db;
  });
  t.mock.method(masterPrisma.company, 'findMany', async () => [{ code: 'down' }, { code: 'beta' }]);
  let seen; let calls;
  t.mock.method(python, 'verifyFace', async (_frames, candidates) => {
    calls += 1;
    const match = candidates.find((c) => c.faceEmbedding === seen);
    return match ? { matched: true, id: match.id } : { matched: false, noFaceDetected: seen === 'NONE' };
  });
  const login = async (face) => {
    seen = face; calls = 0;
    const { status, json } = await call('POST', '/auth/face-login', { faceIdData: ['x'] }, null);
    return [status, json.user?.id, calls];
  };
  assert.deepEqual(await login('FACE-1'), [200, 'u1', 1]);
  assert.deepEqual(await login('FACE-9'), [200, 'u9', 2], 'a person of another company');
  assert.deepEqual(await login('STRANGER'), [401, undefined, 2]);
  assert.deepEqual(await login('NONE'), [422, undefined, 1]);
  other.status = 'INACTIVE';
  assert.deepEqual(await login('FACE-9'), [403, undefined, 2]);
  assert.equal((await call('POST', '/auth/face-login', {}, null)).status, 400);
});

test('a course is only finished by watching the lessons and passing the chapter quizzes', async () => {
  const about = [];
  aiService.generateLessonQuiz = async (_course, titles, source) => { writes += 1; about.push(titles.join()); assert.equal((source.match(/^Lesson "/gm) || []).length, titles.length); assert.doesNotMatch(source, /Section 1/); await new Promise((r) => { setTimeout(r, 20); }); return QUIZ; };
  const quizUrl = (id) => `/courses/c1/lessons/${id}/quiz`;
  const right = QUIZ.map((q) => q.options[0]);
  const twoRight = right.map((a, i) => (i < 2 ? a : 'wrong'));
  const threeRight = right.map((a, i) => (i < 3 ? a : 'wrong'));

  let r = await save({ completed: true, progress: 100, completedLessonIds: ['1', '2', '3', 'made-up'] });
  assert.deepEqual([r.completed, r.progress, r.completedLessonIds], [false, 33, ['1']], 'only the lesson without a quiz counts');

  const asked = await Promise.all([1, 2, 3].map(() => call('POST', quizUrl(2), { lessonTitle: 'Lesson 2', language: 'en' })));
  assert.deepEqual(asked.map((a) => a.json.quiz.length), [5, 5, 5]);
  assert.equal((await call('POST', quizUrl(2), { lessonTitle: 'Lesson 2', language: 'en' })).json.passMark, 0.6);
  assert.equal(writes, 1, 'one quiz for everyone');

  const hand = (id, answers) => save({ completedLessonId: id, quiz: { language: 'en', answers } });
  r = await hand('2', twoRight);
  assert.deepEqual([r.quiz.passed, r.quiz.score, r.completedLessonIds], [false, 2, ['1']]);
  r = await hand('2', threeRight);
  assert.deepEqual([r.quiz.passed, r.completed, r.completedLessonIds], [true, false, ['1', '2']]);
  assert.equal((await call('POST', '/courses/c1/progress', { completedLessonId: '3', quiz: { language: 'en', answers: right } })).status, 409, 'a quiz that was never given');
  await call('POST', quizUrl(3), { lessonTitle: 'Lesson 3', language: 'en' });
  r = await hand('3', right);
  assert.deepEqual([r.completed, r.progress], [true, 100]);

  course.curriculum.lessons[1].sourceSections[0].text += ' New rule.';
  await call('POST', quizUrl(2), { lessonTitle: 'Lesson 2', language: 'en' });
  assert.equal(writes, 3, 'a changed lesson gets a new quiz');
  assert.deepEqual(about, ['Lesson 1,Lesson 2', 'Lesson 1,Lesson 2,Lesson 3', 'Lesson 1,Lesson 2'], 'a chapter quiz covers its lessons, the last one the whole course');
});

test('course assignments are replaced together or not at all', async () => {
  assignments = ['old'];
  const table = {
    deleteMany: () => ({ run: (rows) => rows.splice(0) }),
    createMany: ({ data }) => ({ run: (rows) => { if (data.some((d) => d.courseId === 'gone')) throw new Error('foreign key'); rows.push(...data.map((d) => d.courseId)); } }),
    findMany: async () => assignments.map((courseId) => ({ courseId, course: { title: courseId } })),
  };
  const client = {
    ...db,
    userCourseAssignment: table,
    $transaction: async (steps) => { const copy = [...assignments]; steps.forEach((s) => s.run(copy)); assignments = copy; },
  };
  const assign = (courseIds) => new Promise((resolve) => {
    const res = { code: 200, status(s) { this.code = s; return this; }, json() { resolve(this.code); } };
    tenantStorage.run({ client }, () => userController.assignCoursesToUser({ params: { id: 'u1' }, body: { courseIds } }, res));
  });
  assert.equal(await assign(['new', 'gone']), 500);
  assert.deepEqual(assignments, ['old']);
  assert.equal(await assign(['new']), 200);
  assert.deepEqual(assignments, ['new']);
});

test('replacing the course file stops its video run and removes the old videos; a huge file is refused', async () => {
  const { default: jobs } = await import('../services/videoJobStore.js');
  const { default: jwt } = await import('jsonwebtoken');
  const { JWT_SECRET } = await import('../config/jwtConfig.js');
  const done = [];
  jobs.cancelRuns = async (_db, id, reason) => { done.push(`cancel ${id}: ${reason}`); };
  jobs.deleteCourseVideoRecords = async (_db, id) => { done.push(`delete ${id}`); throw new Error('stop here'); };
  db.admin.findUnique = async () => ({ id: 'boss' });
  db.course.update = async () => { done.push('update'); };
  db.courseProgress.updateMany = async ({ where, data }) => { done.push({ where, data }); };
  db.$transaction = async (steps) => { await Promise.all(steps); throw new Error('the test ends here'); };
  const put = async (size) => {
    const form = new FormData();
    form.append('file', new Blob(['x'.repeat(size)]), 'new.txt');
    const headers = { Authorization: `Bearer ${jwt.sign({ id: 'boss', role: 'ADMIN', tenantCode: 'acme' }, JWT_SECRET)}` };
    return (await fetch(`${base}/courses/c1`, { method: 'PUT', headers, body: form })).status;
  };
  assert.notEqual(await put(2 * 1024 * 1024), 200);
  assert.deepEqual(done, [], 'too large: nothing is touched');
  await put(100);
  assert.deepEqual(done, ['cancel c1: Course file replaced', 'delete c1', 'update',
    { where: { courseId: 'c1', completed: false }, data: { progress: 0, completedLessonIds: '[]' } }]);
});

test('without a mail server no reset code is given out', async () => {
  const { forgotPassword } = await import('../controllers/admin/authController.js');
  db.admin.findUnique = async () => ({ id: 'boss', email: 'boss@acme.com' });
  const out = {};
  const res = { status(s) { out.status = s; return this; }, json(body) { out.body = body; return this; } };
  await forgotPassword({ body: { email: 'boss@acme.com', companyCode: 'acme' } }, res);
  assert.equal(out.status, 503);
  assert.deepEqual(Object.keys(out.body), ['error']);
});
