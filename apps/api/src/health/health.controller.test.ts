import { describe, expect, it } from 'vitest';
import { HttpException } from '@nestjs/common';
import { HealthController } from './health.controller';
import type { PrismaService } from '../common/prisma.service';
import type { RedisService } from '../common/redis.service';
import { runCheck } from '../common/readiness';

function controller(db: () => Promise<unknown>, ping: () => Promise<unknown>) {
  const prisma = { $queryRaw: () => db() } as unknown as PrismaService;
  const redis = { client: { ping } } as unknown as RedisService;
  return new HealthController(prisma, redis);
}

const ok = () => Promise.resolve(1);
const down = () => Promise.reject(new Error('ECONNREFUSED db.internal:5432 password=hunter2'));

describe('HealthController', () => {
  it('reports ok with uptime and timestamp, touching no dependency', () => {
    const result = controller(down, down).check();
    expect(result.status).toBe('ok');
    expect(result.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(new Date(result.timestamp).getTime()).not.toBeNaN();
  });

  it('is ready when Postgres and Redis answer', async () => {
    await expect(controller(ok, ok).ready()).resolves.toEqual({
      status: 'ok',
      checks: { database: 'ok', redis: 'ok' },
    });
  });

  it('is 503 when a dependency is down, and says which without its error text', async () => {
    const error = await controller(ok, down)
      .ready()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    const http = error as HttpException;
    expect(http.getStatus()).toBe(503);
    expect(http.getResponse()).toEqual({
      status: 'unavailable',
      checks: { database: 'ok', redis: 'down' },
    });
    expect(JSON.stringify(http.getResponse())).not.toContain('hunter2');
  });

  it('treats a hanging dependency as down after the timeout', async () => {
    const started = Date.now();
    await expect(runCheck(() => new Promise(() => undefined), 50)).resolves.toBe('down');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
