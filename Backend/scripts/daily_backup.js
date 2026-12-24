import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendDir = path.resolve(__dirname, '..');

// Load environment variables
dotenv.config({ path: path.join(backendDir, '.env') });

const RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_RUN_MS = 6 * 60 * 60 * 1000; // an unfinished run this old was killed
const FOLDER_PREFIX = 'backup_';
// The app runs from the project root on the server and from Backend in development.
const UPLOAD_DIRS = [
  { name: 'Backend', dir: path.join(backendDir, 'uploads') },
  { name: 'root', dir: path.join(backendDir, '..', 'uploads') },
];
// Set BACKUP_DIR to another disk, or a disk failure takes the backups with it.
const defaultBackupsDir = () => process.env.BACKUP_DIR || path.join(backendDir, 'backups');

function findPgDumpExecutable() {
  const commonPaths = [
    'pg_dump',
    'C:\\Program Files\\PostgreSQL\\17\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\16\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\15\\bin\\pg_dump.exe',
    'C:\\Program Files\\PostgreSQL\\14\\bin\\pg_dump.exe',
    '/usr/bin/pg_dump',
    '/usr/local/bin/pg_dump'
  ];

  for (const p of commonPaths) {
    if (p === 'pg_dump') continue;
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return 'pg_dump';
}

function parseDbUrl(rawUrl) {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const dbName = parsed.pathname.replace(/^\//, '').split('?')[0];
    return {
      host: parsed.hostname || 'localhost',
      port: parsed.port || '5432',
      user: decodeURIComponent(parsed.username || 'postgres'),
      password: decodeURIComponent(parsed.password || ''),
      database: dbName,
      fullUrl: rawUrl
    };
  } catch (err) {
    console.error('Failed to parse database connection URL:', err.message);
    return null;
  }
}

async function dumpDatabase(pgDumpPath, dbConfig, outputPath) {
  console.log(`[Backup] Dumping database: ${dbConfig.database} on ${dbConfig.host}:${dbConfig.port}...`);

  const args = [
    '-h', dbConfig.host,
    '-p', String(dbConfig.port),
    '-U', dbConfig.user,
    '-d', dbConfig.database,
    '-F', 'c', // Custom compressed format (standard, reliable, restorable with pg_restore)
    '-b', // Include large objects / blobs
    '-v', // Verbose
    '-f', outputPath
  ];

  const env = {
    ...process.env,
    PGPASSWORD: dbConfig.password
  };

  try {
    const { stdout, stderr } = await execFileAsync(pgDumpPath, args, { env, maxBuffer: 100 * 1024 * 1024 });
    const stats = fs.statSync(outputPath);
    console.log(`[Backup] Successfully created ${path.basename(outputPath)} (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
    return true;
  } catch (error) {
    console.error(`[Backup] Dump failed for ${dbConfig.database}:`, error.message);
    fs.rmSync(outputPath, { force: true }); // half a dump must not look like a backup
    return false;
  }
}

function cleanOldBackups(backupDir, retentionDays) {
  if (!fs.existsSync(backupDir)) return;
  const now = Date.now();
  const maxAgeMs = retentionDays * DAY_MS;

  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  for (const entry of entries) {
    // Only our own dated folders: BACKUP_DIR may hold other things, and "uploads" is kept.
    if (entry.isDirectory() && entry.name.startsWith(FOLDER_PREFIX)) {
      const dirPath = path.join(backupDir, entry.name);
      try {
        const stats = fs.statSync(dirPath);
        if (now - stats.mtimeMs > maxAgeMs) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          console.log(`[Backup Cleanup] Removed expired backup archive: ${entry.name}`);
        }
      } catch (err) {
        console.warn(`[Backup Cleanup] Notice cleaning ${entry.name}:`, err.message);
      }
    }
  }
}

/** Every database to back up: main, master and one per company, each once. */
export function backupTargets(mainUrl, masterUrl, companies = []) {
  const seen = new Set();
  return [
    { label: 'primary', url: mainUrl },
    { label: 'master', url: masterUrl },
    ...companies.map((c) => ({ label: `company_${c.code}`, url: c.dbUrl })),
  ].flatMap(({ label, url }) => {
    const config = parseDbUrl(url);
    if (!config) return [{ label, config: null }]; // reported as failed, never skipped silently
    const key = `${config.host}:${config.port}/${config.database}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ label, config }];
  });
}

/** Copies new and changed uploads into one mirror. Files deleted by the app stay in the mirror. */
async function mirrorUploads(uploadDirs, targetDir) {
  for (const { name, dir } of uploadDirs) {
    if (!fs.existsSync(dir)) continue;
    await fs.promises.cp(dir, path.join(targetDir, name), {
      recursive: true,
      preserveTimestamps: true,
      filter: (from, to) => {
        if (path.basename(from) === 'tmp-course-uploads') return false;
        const source = fs.statSync(from, { throwIfNoEntry: false });
        if (!source) return false; // deleted while copying
        if (source.isDirectory()) return true;
        const copy = fs.statSync(to, { throwIfNoEntry: false });
        return !copy || copy.size !== source.size || Math.abs(copy.mtimeMs - source.mtimeMs) > 2000;
      },
    });
  }
}

async function listCompanyDatabases() {
  const { default: masterPrisma } = await import('../config/masterPrisma.js');
  return masterPrisma.company.findMany({ select: { code: true, dbUrl: true } });
}

/** True when no backup finished in the last day and none is running. */
export function isBackupDue(backupsDir = defaultBackupsDir(), now = Date.now()) {
  if (!fs.existsSync(backupsDir)) return true;
  return !fs.readdirSync(backupsDir).some((name) => {
    if (!name.startsWith(FOLDER_PREFIX)) return false;
    const age = now - fs.statSync(path.join(backupsDir, name)).mtimeMs;
    return age < (name.endsWith('.partial') ? STALE_RUN_MS : DAY_MS);
  });
}

export async function runDailyBackup({
  backupsDir = defaultBackupsDir(),
  uploadDirs = UPLOAD_DIRS,
  listCompanies = listCompanyDatabases,
  dump = (config, outFile) => dumpDatabase(findPgDumpExecutable(), config, outFile),
} = {}) {
  console.log(`[Daily Backup] Starting backup at ${new Date().toISOString()}`);

  const targetDir = path.join(backupsDir, `${FOLDER_PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const workDir = `${targetDir}.partial`;
  fs.mkdirSync(workDir, { recursive: true });

  const { getMasterDbUrl } = await import('../config/masterPrisma.js'); // after .env is loaded
  const failed = [];
  let companies = [];
  try {
    companies = await listCompanies();
  } catch (err) {
    console.error('[Backup] Could not list the companies:', err.message);
    failed.push('company list');
  }

  let count = 0;
  for (const { label, config } of backupTargets(process.env.DATABASE_URL, getMasterDbUrl(), companies)) {
    if (!config) failed.push(`${label} (no readable database address)`);
    else if (await dump(config, path.join(workDir, `${config.database}_${label}.dump`))) count += 1;
    else failed.push(config.database);
  }

  try {
    await mirrorUploads(uploadDirs, path.join(backupsDir, 'uploads'));
  } catch (err) {
    console.error('[Backup] Could not copy the uploaded files:', err.message);
    failed.push('uploaded files');
  }

  fs.renameSync(workDir, targetDir);
  // Old backups are only dropped when there is a complete new one.
  if (failed.length === 0) cleanOldBackups(backupsDir, RETENTION_DAYS);

  if (failed.length) console.error(`[Daily Backup] INCOMPLETE: ${count} database(s) saved to ${targetDir}. Failed: ${failed.join(', ')}`);
  else console.log(`[Daily Backup] Completed: ${count} database(s) and the uploaded files saved to ${backupsDir}`);

  return { success: failed.length === 0, backupDir: targetDir, count, failed };
}

// Allow standalone execution: node scripts/daily_backup.js
if (process.argv[1] && process.argv[1].endsWith('daily_backup.js')) {
  runDailyBackup()
    .then(({ success }) => process.exit(success ? 0 : 1))
    .catch((err) => {
      console.error('Fatal backup error:', err);
      process.exit(1);
    });
}
