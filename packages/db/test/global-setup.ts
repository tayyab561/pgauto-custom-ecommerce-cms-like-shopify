import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

/**
 * Provisions a dedicated test database before the suite runs:
 * create if absent -> apply every migration -> seed.
 *
 * Deliberately non-destructive: nothing here drops a database or a schema.
 * `prisma migrate deploy` only rolls migrations forward, and the seed script
 * clears its own tables before inserting, which is enough to give tests a
 * deterministic dataset. Re-proving "migrations apply to a truly empty
 * database" on every run would need `prisma migrate reset`, which is
 * destructive and gated behind explicit developer consent — run it by hand:
 *
 *   pnpm --filter @pgautohub/db exec prisma migrate reset --force
 */

const DEV_URL = 'postgresql://pgautohub:pgautohub_dev@localhost:5432/pgautohub';
const TEST_DB = 'pgautohub_test';

export function testDatabaseUrl(): string {
  const base = process.env.DATABASE_URL ?? DEV_URL;
  // Swap the database name, preserving any query string.
  return base.replace(/\/([^/?]+)(\?|$)/, `/${TEST_DB}$2`);
}

function maintenanceUrl(): string {
  const base = process.env.DATABASE_URL ?? DEV_URL;
  return base.replace(/\/([^/?]+)(\?|$)/, `/postgres$2`);
}

async function createDatabaseIfAbsent(): Promise<void> {
  const admin = new PrismaClient({ datasources: { db: { url: maintenanceUrl() } } });
  try {
    const existing = await admin.$queryRawUnsafe<{ oid: number }[]>(
      `SELECT oid FROM pg_database WHERE datname = '${TEST_DB}'`,
    );
    if (existing.length === 0) {
      await admin.$executeRawUnsafe(`CREATE DATABASE "${TEST_DB}"`);
    }
  } finally {
    await admin.$disconnect();
  }
}

export async function setup(): Promise<void> {
  const url = testDatabaseUrl();

  // Guard: a misparsed URL must never point this at the dev database.
  if (!url.includes(`/${TEST_DB}`)) {
    throw new Error(`Refusing to run: test URL does not target ${TEST_DB} (got ${url})`);
  }

  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const env = { ...process.env, DATABASE_URL: url };

  try {
    await createDatabaseIfAbsent();
    execSync('pnpm exec prisma migrate deploy', { cwd: packageRoot, env, stdio: 'pipe' });
    execSync('node src/seed.ts', { cwd: packageRoot, env, stdio: 'pipe' });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Could not provision the ${TEST_DB} database. Is Postgres up? ` +
        `Run: docker compose up -d\n\n${detail}`,
    );
  }

  // Test files read this to connect.
  process.env.TEST_DATABASE_URL = url;
}
