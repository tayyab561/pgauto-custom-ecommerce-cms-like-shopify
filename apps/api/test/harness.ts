import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import type { AdminRole } from '@pgautohub/shared';
import { hashPassword } from '@pgautohub/shared';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/common/configure-app';
import { PrismaService } from '../src/common/prisma.service';
import { RedisService } from '../src/common/redis.service';

export const TEST_PASSWORD = 'test-password-1234';

export interface Harness {
  app: INestApplication;
  prisma: PrismaService;
  redis: RedisService;
  close: () => Promise<void>;
}

export async function createHarness(
  options: {
    /** Replace providers, e.g. the payment gateway with a fake (no network in tests). */
    override?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
  } = {},
): Promise<Harness> {
  let builder = Test.createTestingModule({ imports: [AppModule] });
  if (options.override) builder = options.override(builder);
  const moduleRef = await builder.compile();

  // rawBody as in main.ts: webhook signatures are verified over the raw bytes.
  const app = moduleRef.createNestApplication({ rawBody: true });
  configureApp(app);
  await app.init();

  const prisma = app.get(PrismaService);
  const redis = app.get(RedisService);

  return {
    app,
    prisma,
    redis,
    close: async () => {
      await app.close();
    },
  };
}

export function http(app: INestApplication) {
  return request(app.getHttpServer());
}

/**
 * Clears only the key families this suite creates, on Redis database 15.
 * Scoped rather than a blanket flush so a misconfigured REDIS_URL cannot wipe
 * real data.
 */
export async function resetTestRedis(redis: RedisService): Promise<void> {
  for (const pattern of [
    'session:*',
    'sessions:*',
    'ratelimit:*',
    'totp_challenge:*',
    'totp_used:*',
    'taxcalc:*',
  ]) {
    const keys = await redis.client.keys(pattern);
    if (keys.length > 0) await redis.client.del(...keys);
  }
}

/**
 * Unique per test process *and* per run. The test database persists between
 * runs and Windows reuses process ids, so `pid + counter` alone collided with
 * rows an earlier run left behind.
 */
export const RUN_TOKEN = `${process.pid}-${randomBytes(4).toString('hex')}`;

let uniqueCounter = 0;
export function uniqueEmail(prefix: string): string {
  uniqueCounter += 1;
  return `${prefix}-${RUN_TOKEN}-${uniqueCounter}@example.test`;
}

export async function createAdmin(
  prisma: PrismaService,
  role: AdminRole,
  email = uniqueEmail(role.toLowerCase()),
): Promise<{ id: string; email: string; role: AdminRole }> {
  const user = await prisma.adminUser.create({
    data: { email, passwordHash: await hashPassword(TEST_PASSWORD), role },
  });
  return { id: user.id, email: user.email, role: user.role };
}

/** Logs in and returns the session cookie for use with `.set('Cookie', ...)`. */
export async function loginAdmin(
  app: INestApplication,
  email: string,
  password = TEST_PASSWORD,
): Promise<string> {
  const response = await http(app)
    .post('/api/v1/auth/admin/login')
    .send({ email, password })
    .expect(200);

  const cookies = response.headers['set-cookie'] as unknown as string[] | undefined;
  const session = cookies?.find((c) => c.startsWith('pgah_admin='));
  if (!session) throw new Error(`No admin session cookie in login response for ${email}`);
  return session.split(';')[0]!;
}

export async function createSeededVariant(prisma: PrismaService, priceMinor = 19999) {
  const suffix = `${RUN_TOKEN}-${(uniqueCounter += 1)}`;
  const product = await prisma.product.create({
    data: {
      title: `Harness Wheel ${suffix}`,
      slug: `harness-wheel-${suffix}`,
      status: 'ACTIVE',
    },
  });
  return prisma.variant.create({
    data: { productId: product.id, sku: `HARNESS-${suffix}`, priceMinor },
  });
}
