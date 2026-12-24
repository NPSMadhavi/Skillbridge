// Each company has its own database. Two fake company databases behind the real tenant middleware,
// login checks and course routes: nothing of one company may be reached from the other.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const home = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-'));
const looked = [];
const writes = [];
let server; let base; let sign;

const COURSES = { default: ['main-course'], acme: ['acme-course', 'acme-open'], globex: ['globex-course'] };
const ASSIGNED = { 'acme-course': ['acme-student'], 'globex-course': ['globex-student'], 'main-course': ['main-student'] };

function companyDb(code) {
  const find = async ({ where }) => {
    looked.push(code);
    return COURSES[code].includes(where.id)
      ? { id: where.id, title: `${code} secret`, description: '', fileName: 'a.pdf', fileText: '', curriculum: { lessons: [] }, chunks: [], createdAt: new Date(), updatedAt: new Date() }
      : null;
  };
  const write = (what) => async () => { writes.push(`${code}:${what}`); return {}; };
  return {
    course: { findUnique: find, update: write('update'), delete: write('delete') },
    user: { findFirst: async () => null, findUnique: async ({ where }) => ({ status: where.id === 'acme-blocked' ? 'INACTIVE' : 'ACTIVE' }) },
    admin: { findUnique: async ({ where }) => (where.id === `${code}-admin` ? { id: where.id } : null) },
    userCourseAssignment: {
      count: async ({ where }) => (ASSIGNED[where.courseId] || []).length,
      findFirst: async ({ where }) => ((ASSIGNED[where.courseId] || []).some((u) => where.userId.in.includes(u)) ? { id: 'a' } : null),
      deleteMany: write('assignments'),
    },
    courseProgress: { deleteMany: write('progress') },
    courseChunk: { deleteMany: write('chunks'), findFirst: async () => null },
    $queryRaw: async () => [], $executeRaw: async () => 0, $queryRawUnsafe: async () => [], $executeRawUnsafe: async () => 0,
  };
}

before(async () => {
  // Nothing here may reach a real database, whatever .env says.
  for (const name of ['DATABASE_URL', 'MASTER_DATABASE_URL']) process.env[name] = 'postgresql://test:test@127.0.0.1:1/none';
  for (const name of ['SKILLBRIDGE_LLM_GATEWAY_URL', 'LLM_GATEWAY_URL', 'PYTHON_SERVICE_URL']) process.env[name] = 'http://127.0.0.1:1';
  await import('dotenv/config');
  const { default: express } = await import('express');
  const { default: jwt } = await import('jsonwebtoken');
  const { tenantService } = await import('../services/tenantService.js');
  const { resolveTenant } = await import('../middleware/tenantMiddleware.js');
  const { JWT_SECRET } = await import('../config/jwtConfig.js');
  const { default: courses } = await import('../routes/courses.js');

  const dbs = Object.fromEntries(Object.keys(COURSES).map((code) => [code, companyDb(code)]));
  tenantService.getTenantClient = async (code) => dbs[code] || assert.fail(`unknown company ${code}`);
  sign = (id, tenantCode, role = 'STUDENT') => jwt.sign({ id, role, tenantCode }, JWT_SECRET);

  process.chdir(tmp);
  for (const id of Object.values(COURSES).flat()) {
    fs.mkdirSync(path.join('uploads', 'courses', id, 'slides'), { recursive: true });
    fs.writeFileSync(path.join('uploads', 'courses', id, 'slides', 'Slide1.png'), 'png');
  }
  const app = express();
  app.use(express.json());
  app.use('/courses', resolveTenant, courses);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/courses`;
});
after(() => {
  process.chdir(home);
  server?.close();
  server?.closeAllConnections?.();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const call = async (method, url, token, headers = {}) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify({ message: 'hi', lessonTitle: 'x', question: 'q', answer: 'a', title: 'Changed' }),
  });
  return { status: res.status, text: await res.text() };
};

const LEARNER_ROUTES = [
  ['GET', ''], ['GET', '/file'], ['GET', '/slides/1/image'], ['GET', '/pages/1/image'], ['GET', '/processing-status'],
  ['GET', '/languages'], ['GET', '/videos/status'], ['GET', '/videos/en/lesson.mp4'], ['GET', '/lessons/1/translation'],
  ['GET', '/chunks/1/translation'], ['POST', '/chunks/1/translate'], ['POST', '/pretranslate'], ['POST', '/chat'],
  ['POST', '/lessons/1/explain'], ['POST', '/lessons/1/quiz'], ['POST', '/lessons/1/check-answer'], ['POST', '/page/1/explain'],
];

test('no course route answers without a login, even when a company is named', async () => {
  for (const [method, url] of LEARNER_ROUTES) {
    const r = await call(method, `/acme-course${url}`, null, { 'x-tenant-id': 'acme' });
    assert.equal(r.status, 401, `${method} ${url}`);
  }
});

test("another company's course does not exist, and only the caller's own database is asked", async () => {
  for (const id of ['globex-course', 'main-course']) {
    for (const [method, url] of LEARNER_ROUTES) {
      looked.length = 0;
      const r = await call(method, `/${id}${url}`, sign('acme-student', 'acme'));
      assert.equal(r.status, 404, `${method} ${id}${url}`);
      assert.ok(!r.text.includes('secret'));
      assert.deepEqual([...new Set(looked)], ['acme'], `${method} ${id}${url}`);
    }
  }
});

test("an admin cannot change or delete another company's course or its files", async () => {
  writes.length = 0;
  const admin = sign('acme-admin', 'acme', 'ADMIN');
  assert.equal((await call('PUT', '/globex-course', admin)).status, 404);
  assert.equal((await call('DELETE', '/globex-course', admin)).status, 404);
  assert.equal((await call('GET', '/globex-course', admin, { 'x-tenant-id': 'globex' })).status, 403);
  assert.deepEqual(writes, []);
  assert.ok(fs.existsSync(path.join('uploads', 'courses', 'globex-course', 'slides', 'Slide1.png')));
});

test('people of the company still open their courses', async () => {
  const student = sign('acme-student', 'acme');
  assert.equal((await call('GET', '/acme-course', student)).status, 200);
  assert.equal((await call('GET', `/acme-course/slides/1/image?token=${student}`)).status, 200);
  assert.equal((await call('GET', '/acme-course', sign('acme-admin', 'acme', 'ADMIN'))).status, 200);
  assert.equal((await call('GET', '/acme-open', sign('acme-other', 'acme'))).status, 200, 'assigned to nobody: open to the company');
});

test('a blocked learner is refused although the token is still valid', async () => {
  assert.equal((await call('GET', '/acme-open', sign('acme-blocked', 'acme'))).status, 401);
});

test('a learner who is not assigned is refused on every learner route', async () => {
  for (const [method, url] of LEARNER_ROUTES) {
    assert.equal((await call(method, `/acme-course${url}`, sign('acme-other', 'acme'))).status, 403, `${method} ${url}`);
  }
});
