import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PrismaClient } from '@pgautohub/db';

/**
 * Points the API test suite at an isolated database and Redis namespace.
 *
 * Non-destructive by design: it creates the test database if missing and rolls
 * migrations forward, but never drops anything. Redis uses database index 15,
 * which development never touches.
 */

const DEV_URL = 'postgresql://pgautohub:pgautohub_dev@localhost:5432/pgautohub';
const TEST_DB = 'pgautohub_test';
// Overridable so the suite can run against containers on another machine.
// Whatever the host, it must stay on database 15: resetTestRedis deletes keys.
const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15';

function swapDatabase(url: string, name: string): string {
  return url.replace(/\/([^/?]+)(\?|$)/, `/${name}$2`);
}

export async function setup(): Promise<void> {
  const base = process.env.DATABASE_URL ?? DEV_URL;
  const url = swapDatabase(base, TEST_DB);

  if (!url.includes(`/${TEST_DB}`)) {
    throw new Error(`Refusing to run: test URL does not target ${TEST_DB} (got ${url})`);
  }
  if (!/\/15$/.test(TEST_REDIS_URL)) {
    throw new Error(
      `Refusing to run: TEST_REDIS_URL must use Redis database 15 (got ${TEST_REDIS_URL})`,
    );
  }

  const admin = new PrismaClient({ datasources: { db: { url: swapDatabase(base, 'postgres') } } });
  try {
    const existing = await admin.$queryRawUnsafe<{ oid: number }[]>(
      `SELECT oid FROM pg_database WHERE datname = '${TEST_DB}'`,
    );
    if (existing.length === 0) await admin.$executeRawUnsafe(`CREATE DATABASE "${TEST_DB}"`);
  } catch (err) {
    throw new Error(
      `Could not reach Postgres. Is it up? Run: docker compose up -d\n\n${String(err)}`,
    );
  } finally {
    await admin.$disconnect();
  }

  const dbPackage = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    '..',
    'packages',
    'db',
  );
  execSync('pnpm exec prisma migrate deploy', {
    cwd: dbPackage,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });

  process.env.DATABASE_URL = url;
  process.env.TEST_DATABASE_URL = url;
  process.env.REDIS_URL = TEST_REDIS_URL;
  // Lets tests count statements, which is how N+1 regressions are caught.
  process.env.PRISMA_LOG_QUERIES = '1';
  // Isolated bucket so tests never write into development media.
  process.env.S3_BUCKET = process.env.S3_BUCKET ?? 'pgautohub-test';
}
