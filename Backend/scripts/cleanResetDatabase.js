import readline from 'readline/promises';
import { fileURLToPath } from 'url';
import bcrypt from 'bcryptjs';
import masterPrisma from '../config/masterPrisma.js';
import prisma from '../config/prisma.js';
import { tenantService } from '../services/tenantService.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Throws unless every database that would be wiped is on this computer and this is not production.
 * The host alone is not enough: the live server also reaches its database at 127.0.0.1.
 */
export function assertResetAllowed(env, companyDbUrls = []) {
  if (env.NODE_ENV === 'production') throw new Error('Refused: NODE_ENV is production.');
  const urls = [env.DATABASE_URL, env.MASTER_DATABASE_URL || env.DATABASE_URL, env.DB_BASE_URL, ...companyDbUrls].filter(Boolean);
  if (!env.DATABASE_URL) throw new Error('Refused: DATABASE_URL is not set.');
  for (const url of urls) {
    const { hostname } = new URL(url);
    if (!LOCAL_HOSTS.has(hostname)) throw new Error(`Refused: the database host "${hostname}" is not this computer.`);
  }
}

/** Shows what will be deleted; only typing the main database's name continues. */
async function confirmReset(companies) {
  if (!process.stdin.isTTY) throw new Error('Refused: run this in a terminal, it needs a typed confirmation.');
  const dbName = new URL(process.env.DATABASE_URL).pathname.slice(1);
  console.log(`This permanently deletes ${companies.length} company database(s) and every course and user in "${dbName}":`);
  companies.forEach((c) => console.log(`  - ${c.name} (${c.dbName})`));
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`Type ${dbName} to continue: `);
  prompt.close();
  if (answer.trim() !== dbName) throw new Error('Cancelled: nothing was deleted.');
}

async function cleanReset() {
  assertResetAllowed(process.env); // before any connection is made
  if (!process.env.SUPER_ADMIN_PASSWORD || !process.env.ADMIN_PASSWORD) {
    throw new Error('Set SUPER_ADMIN_PASSWORD and ADMIN_PASSWORD in .env first.');
  }
  const allCompanies = await masterPrisma.company.findMany();
  assertResetAllowed(process.env, allCompanies.map((c) => c.dbUrl));
  const companies = allCompanies.filter((c) => c.code !== 'default');
  await confirmReset(companies);

  console.log('=== STARTING DATABASE CLEAN & RESET ===');

  // 1. Clean non-default companies from Master DB
  console.log('[1/4] Cleaning test tenant companies...');
  for (const comp of companies) {
    console.log(`  Deleting test company "${comp.name}" (${comp.code})...`);
    try {
      await tenantService.deleteCompany(comp.id, { dropDatabase: true });
      console.log(`  Successfully deleted company and dropped db: ${comp.dbName}`);
    } catch (err) {
      console.warn(`  Failed to delete company ${comp.name}:`, err.message);
    }
  }

  // 2. Reset Super Admin credentials in Master DB
  console.log('[2/4] Resetting Super Admin credentials...');
  const superAdminEmail = (process.env.SUPER_ADMIN_EMAIL || 'superadmin@skillbridge.com').toLowerCase().trim();
  const superAdminPassword = process.env.SUPER_ADMIN_PASSWORD;
  const superAdminName = 'Global Super Admin';
  const superAdminHash = await bcrypt.hash(superAdminPassword, 10);

  await masterPrisma.superAdmin.upsert({
    where: { email: superAdminEmail },
    update: {
      passwordHash: superAdminHash,
      name: superAdminName
    },
    create: {
      email: superAdminEmail,
      passwordHash: superAdminHash,
      name: superAdminName
    }
  });
  console.log(`  Super Admin ready: ${superAdminEmail}`);

  // 3. Clean default tenant database data (courses, users, chunks)
  console.log('[3/4] Cleaning default tenant database records...');
  try {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "CourseChunk", "CourseProgress", "UserCourseAssignment", "Course" CASCADE;`);
    console.log('  Cleaned courses and vector chunks.');
  } catch (err) {
    console.log('  Course cleanup notice:', err.message);
  }

  try {
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "User" CASCADE;`);
    console.log('  Cleaned test users.');
  } catch (err) {
    console.log('  User cleanup notice:', err.message);
  }

  // 4. Reset Default Tenant Admin
  console.log('[4/4] Setting default tenant Admin...');
  const tenantAdminEmail = (process.env.ADMIN_EMAIL || 'admin@skillbridge.com').toLowerCase().trim();
  const tenantAdminPassword = process.env.ADMIN_PASSWORD;
  const tenantAdminHash = await bcrypt.hash(tenantAdminPassword, 12);

  await prisma.admin.upsert({
    where: { email: tenantAdminEmail },
    update: {
      passwordHash: tenantAdminHash
    },
    create: {
      email: tenantAdminEmail,
      passwordHash: tenantAdminHash
    }
  });
  console.log(`  Tenant Admin ready: ${tenantAdminEmail}`);

  // Ensure default company structure in master DB
  await tenantService.ensureDefaultCompany();

  console.log('=== DATABASE CLEAN & RESET COMPLETE ===');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cleanReset()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await masterPrisma.$disconnect();
      await prisma.$disconnect();
    });
}
