/**
 * Creates the video generation tables (VideoProject, VideoJob, VideoJobTask, VideoOutput) in the
 * default database and in every active company's tenant database.
 *
 * Additive and idempotent (CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS): running it again
 * changes nothing. Back up the databases first.
 *
 *   node scripts/applyVideoTables.js            apply
 *   node scripts/applyVideoTables.js --check    only report which tables/columns are present
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { tenantService } from '../services/tenantService.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_FILE = path.join(here, '..', 'prisma', 'sql', '20261215_video_jobs.sql');
const CHECK_ONLY = process.argv.includes('--check');

/** Split a SQL file into statements; a DO $$ ... $$ block stays one statement. */
export function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let inDollar = false;
  for (const line of sql.split(/\r?\n/)) {
    if (!inDollar && /^\s*--/.test(line)) continue;
    current += `${line}\n`;
    const dollars = (line.match(/\$\$/g) || []).length;
    if (dollars % 2 === 1) inDollar = !inDollar;
    if (!inDollar && /;\s*$/.test(line)) {
      if (current.trim()) statements.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

async function describe(db) {
  const rows = await db.$queryRaw`
    SELECT table_name, count(*)::int AS columns
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name IN ('VideoProject', 'VideoJob', 'VideoJobTask', 'VideoOutput')
    GROUP BY table_name ORDER BY table_name`;
  return rows.map((r) => `${r.table_name}(${r.columns})`).join(' ') || 'none';
}

async function main() {
  const statements = splitSqlStatements(fs.readFileSync(SQL_FILE, 'utf-8'));
  const companies = (await tenantService.listCompanies())
    .filter((c) => String(c.status || 'ACTIVE').toUpperCase() === 'ACTIVE');
  const codes = [...new Set(['default', ...companies.map((c) => String(c.code || '').toLowerCase()).filter(Boolean)])];

  let failed = 0;
  for (const code of codes) {
    let db;
    try {
      db = await tenantService.getTenantClient(code);
    } catch (err) {
      console.error(`[${code}] cannot connect: ${err.message}`);
      failed += 1;
      continue;
    }
    const [{ name }] = await db.$queryRaw`SELECT current_database() AS name`;
    if (CHECK_ONLY) {
      console.log(`[${code}] ${name}: ${await describe(db)}`);
      continue;
    }
    try {
      // One transaction per database: either every statement applies or none does.
      await db.$transaction(statements.map((st) => db.$executeRawUnsafe(st)));
      console.log(`[${code}] ${name}: applied ${statements.length} statements -> ${await describe(db)}`);
    } catch (err) {
      failed += 1;
      console.error(`[${code}] ${name}: FAILED, nothing changed: ${err.message.split('\n').slice(-2).join(' ')}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
