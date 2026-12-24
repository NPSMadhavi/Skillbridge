// First-password setup, login limits and the company voice, with fake company databases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let express; let jwt; let bcrypt; let JWT_SECRET; let tenantService; let masterPrisma;
let setInitialPassword; let limiter; let resolveCompanyVoiceGender;
const servers = [];

before(async () => {
  // Nothing here may reach a real database, whatever .env says.
  for (const name of ['DATABASE_URL', 'MASTER_DATABASE_URL']) process.env[name] = 'postgresql://test:test@127.0.0.1:1/none';
  await import('dotenv/config');
  process.env.AUTH_RATE_LIMIT_MAX = '30';
  process.env.GENERAL_RATE_LIMIT_MAX = '5';
  ({ default: express } = await import('express'));
  ({ default: jwt } = await import('jsonwebtoken'));
  ({ default: bcrypt } = await import('bcryptjs'));
  ({ JWT_SECRET } = await import('../config/jwtConfig.js'));
  ({ tenantService } = await import('../services/tenantService.js'));
  ({ default: masterPrisma } = await import('../config/masterPrisma.js'));
  ({ setInitialPassword } = await import('../controllers/admin/authController.js'));
  limiter = await import('../middleware/rateLimiter.js');
  ({ resolveCompanyVoiceGender } = await import('../routes/courses.js'));
});

after(() => servers.forEach((s) => s.close()));

async function serve(build) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  build(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

test('a first password is only set in the company that issued the token', async () => {
  const email = 'boss@globex.com';
  const company = (code) => {
    const row = { id: `${code}-admin`, email, passwordHash: 'OLD', mustChangePassword: true };
    return { row, admin: { findUnique: async () => ({ ...row }), update: async ({ data }) => Object.assign(row, data) } };
  };
  const dbs = { acme: company('acme'), globex: company('globex') };
  tenantService.getTenantClient = async (code) => dbs[code];
  Object.defineProperty(masterPrisma, 'company', { configurable: true, value: { findUnique: async () => null } });

  const call = async (claims, companyCode) => {
    const tempToken = jwt.sign({ id: 'acme-admin', email, role: 'ADMIN_PENDING_PASSWORD', tenantCode: 'acme', ...claims }, JWT_SECRET);
    const out = { status: 200 };
    const res = { status(s) { out.status = s; return this; }, json(body) { out.body = body; return this; } };
    await setInitialPassword({ body: { email, companyCode, tempToken, newPassword: 'NewPassword1' } }, res);
    return out;
  };

  assert.equal((await call({}, 'globex')).status, 403, 'another company named in the request');
  assert.equal((await call({ role: 'ADMIN' })).status, 403, 'an ordinary login token');
  assert.equal((await call({ tenantCode: undefined })).status, 403, 'a token without a company');
  assert.equal((await call({ email: 'other@acme.com' })).status, 401, 'another email');
  assert.equal((await call({ id: 'someone-else' })).status, 404, 'another admin with the same email');
  assert.equal(dbs.acme.row.passwordHash, 'OLD');

  const ok = await call({}, 'acme');
  assert.equal(ok.status, 200);
  assert.equal(jwt.verify(ok.body.token, JWT_SECRET).tenantCode, 'acme');
  assert.ok(await bcrypt.compare('NewPassword1', dbs.acme.row.passwordHash));
  assert.equal(dbs.globex.row.passwordHash, 'OLD');
  assert.equal((await call({}, 'acme')).status, 400, 'the token works once');
});

test('an unreachable master database is not reported as a deleted Super Admin', async () => {
  const { requireSuperAdmin } = await import('../middleware/superAdminAuth.js');
  const token = jwt.sign({ id: 'root', role: 'SUPER_ADMIN' }, JWT_SECRET);
  const url = await serve((app) => app.get('/', requireSuperAdmin, (_req, res) => res.json({})));
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status, 503);
});

test('login limits count failures only', async () => {
  const url = await serve((app) => app.post('/login', limiter.authRateLimiter, (req, res) => {
    res.status(req.body.password === 'right' ? 200 : 401).json({});
  }));
  const login = async (ip, email, password) => (await fetch(`${url}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify({ email, password }),
  })).status;

  // A class of 60 behind one office address, all with the right password.
  const everyone = await Promise.all(Array.from({ length: 60 }, (_, i) => login('10.0.0.1', `user${i}@acme.com`, 'right')));
  const refused = everyone.filter((s) => s !== 200).length;
  assert.ok(refused <= 30, `${refused} refused while logging in at the same moment`);
  for (let i = 0; i < 40; i += 1) assert.equal(await login('10.0.0.2', `user${i}@acme.com`, 'right'), 200);

  for (let i = 0; i < 10; i += 1) assert.equal(await login('10.0.0.3', 'victim@acme.com', 'wrong'), 401);
  assert.equal(await login('10.0.0.3', 'VICTIM@acme.com', 'right'), 429, 'guessing one password stops after 10');
  assert.equal(await login('10.0.0.4', 'victim@acme.com', 'right'), 200, 'the real person is not locked out');
  for (let i = 0; i < 20; i += 1) await login('10.0.0.3', `guess${i}@acme.com`, 'wrong');
  assert.equal(await login('10.0.0.3', 'new@acme.com', 'wrong'), 429, 'one address stops after AUTH_RATE_LIMIT_MAX');
});

test('general limit counts signed-in people one by one, and forged tokens by address', async () => {
  const url = await serve((app) => app.get('/x', limiter.generalApiLimiter, (_req, res) => res.json({})));
  const get = async (ip, token) => (await fetch(`${url}/x`, { headers: { 'X-Forwarded-For': ip, Authorization: `Bearer ${token}` } })).status;
  const real = (id, tenantCode) => jwt.sign({ id, tenantCode }, JWT_SECRET);

  for (let i = 0; i < 5; i += 1) assert.equal(await get('10.1.0.1', real('u1', 'acme')), 200);
  assert.equal(await get('10.1.0.1', real('u1', 'acme')), 429);
  assert.equal(await get('10.1.0.1', real('u1', 'globex')), 200, 'same id in another company is another person');

  const forged = [];
  for (let i = 0; i < 6; i += 1) forged.push(await get('10.1.0.2', jwt.sign({ id: `f${i}` }, 'wrong-secret')));
  assert.deepEqual(forged, [200, 200, 200, 200, 200, 429]);
});

test('lesson videos use the voice the company chose', async () => {
  const { default: master } = await import('../prisma/generated/master-client/index.js');
  const { aiConfig } = await import('../config/aiConfig.js');
  const other = aiConfig.video.voiceGender === 'male' ? 'female' : 'male';
  const asked = [];
  Object.defineProperty(masterPrisma, 'company', { configurable: true, value: { findUnique: async ({ where }) => {
    for (const field of Object.keys(where)) assert.ok(field in master.Prisma.CompanyScalarFieldEnum, `Company has no field ${field}`);
    asked.push(where.code);
    return where.code === 'nobody' ? null : { aiVoiceGender: other.toUpperCase() };
  } } });
  assert.equal(await resolveCompanyVoiceGender('acme'), other);
  assert.equal(await resolveCompanyVoiceGender(null), other);
  assert.equal(await resolveCompanyVoiceGender('nobody'), aiConfig.video.voiceGender);
  assert.deepEqual(asked, ['acme', 'default', 'nobody']);
});
