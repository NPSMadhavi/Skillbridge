// Backups cover every company and the uploads; the reset script refuses anything but a local test setup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
const db = (name, host = '127.0.0.1') => `postgresql://u:p@${host}:5432/${name}`;
const uploads = path.join(tmp, 'uploads');
const HOUR = 60 * 60 * 1000;
let backup; let assertResetAllowed;

before(async () => {
  process.env.DATABASE_URL = db('main');
  process.env.MASTER_DATABASE_URL = db('master');
  backup = await import('../scripts/daily_backup.js');
  ({ assertResetAllowed } = await import('../scripts/cleanResetDatabase.js'));
  fs.mkdirSync(path.join(uploads, 'courses'), { recursive: true });
  fs.mkdirSync(path.join(uploads, 'tmp-course-uploads'));
  fs.writeFileSync(path.join(uploads, 'courses', 'a.mp4'), 'one');
  fs.writeFileSync(path.join(uploads, 'tmp-course-uploads', 'b.pdf'), 'x');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const run = (name, options = {}) => backup.runDailyBackup({
  backupsDir: path.join(tmp, name),
  uploadDirs: [{ name: 'Backend', dir: uploads }, { name: 'root', dir: path.join(tmp, 'missing') }],
  listCompanies: async () => [{ code: 'default', dbUrl: db('main') }, { code: 'acme', dbUrl: db('acme') }],
  dump: async (config, file) => { fs.writeFileSync(file, config.database); return true; },
  ...options,
});
const oldFolder = (dir, name) => {
  const folder = path.join(tmp, dir, name);
  fs.mkdirSync(folder, { recursive: true });
  const old = new Date(Date.now() - 30 * 24 * HOUR);
  fs.utimesSync(folder, old, old);
  return folder;
};

test('backup saves main, master and every company once, and mirrors the uploads', async () => {
  const expired = oldFolder('ok', 'backup_old');
  const foreign = oldFolder('ok', 'family-photos');
  const result = await run('ok');
  assert.deepEqual([result.success, result.count, result.failed], [true, 3, []]);
  assert.deepEqual(fs.readdirSync(result.backupDir).map((f) => fs.readFileSync(path.join(result.backupDir, f), 'utf8')).sort(), ['acme', 'main', 'master']);
  const mirror = path.join(tmp, 'ok', 'uploads', 'Backend');
  assert.equal(fs.readFileSync(path.join(mirror, 'courses', 'a.mp4'), 'utf8'), 'one');
  assert.ok(!fs.existsSync(path.join(mirror, 'tmp-course-uploads')));
  assert.ok(!fs.existsSync(expired), 'expired backup removed');
  assert.ok(fs.existsSync(foreign), 'other folders are left alone');

  fs.writeFileSync(path.join(uploads, 'courses', 'a.mp4'), 'changed');
  await run('ok');
  assert.equal(fs.readFileSync(path.join(mirror, 'courses', 'a.mp4'), 'utf8'), 'changed');
});

test('without MASTER_DATABASE_URL the master database the app falls back to is saved', async () => {
  const configured = process.env.MASTER_DATABASE_URL;
  delete process.env.MASTER_DATABASE_URL;
  try {
    const { backupDir } = await run('fallback');
    assert.ok(fs.existsSync(path.join(backupDir, 'skillbridge_master_master.dump')));
  } finally {
    process.env.MASTER_DATABASE_URL = configured;
  }
});

test('an incomplete backup is reported and never deletes old ones', async () => {
  const expired = oldFolder('bad', 'backup_old');
  const failures = {
    dump: { dump: async (config) => config.database !== 'acme' },
    'company list': { listCompanies: async () => { throw new Error('no master'); } },
    address: { listCompanies: async () => [{ code: 'acme', dbUrl: '' }] },
  };
  for (const [what, options] of Object.entries(failures)) {
    const result = await run('bad', options);
    assert.equal(result.success, false, what);
    assert.equal(result.failed.length, 1, what);
  }
  assert.ok(fs.existsSync(expired));
});

test('a backup is due once a day, and not while one is running', () => {
  const dir = path.join(tmp, 'due');
  assert.equal(backup.isBackupDue(dir), true);
  fs.mkdirSync(path.join(dir, 'uploads'), { recursive: true });
  assert.equal(backup.isBackupDue(dir), true);
  fs.mkdirSync(path.join(dir, 'backup_1.partial'));
  assert.equal(backup.isBackupDue(dir), false);
  assert.equal(backup.isBackupDue(dir, Date.now() + 7 * HOUR), true, 'that run was killed');
  fs.renameSync(path.join(dir, 'backup_1.partial'), path.join(dir, 'backup_1'));
  assert.equal(backup.isBackupDue(dir, Date.now() + 23 * HOUR), false);
  assert.equal(backup.isBackupDue(dir, Date.now() + 25 * HOUR), true);
});

test('database reset only runs on a local, non-production setup', () => {
  const local = { DATABASE_URL: db('main', 'localhost'), MASTER_DATABASE_URL: db('master') };
  assert.doesNotThrow(() => assertResetAllowed(local, [db('acme')]));
  assert.throws(() => assertResetAllowed({ ...local, NODE_ENV: 'production' }), /production/);
  assert.throws(() => assertResetAllowed({}), /not set/);
  for (const name of ['DATABASE_URL', 'MASTER_DATABASE_URL', 'DB_BASE_URL']) {
    assert.throws(() => assertResetAllowed({ ...local, [name]: db('x', 'db.example.com') }), /not this computer/, name);
  }
  assert.throws(() => assertResetAllowed(local, [db('acme', '10.0.0.9')]), /not this computer/);
});
