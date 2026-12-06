import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DomainEvent } from '@pgautohub/shared';
import {
  RUN_TOKEN,
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
} from '../../test/harness';
import { DomainEventsService } from '../common/domain-events.service';
import { OpsService, WORKER_HEARTBEAT_KEY, cleanReason } from './ops.service';

describe('job failures and queue health (pre-launch)', () => {
  let h: Harness;
  let ops: OpsService;

  beforeAll(async () => {
    h = await createHarness();
    await resetTestRedis(h.redis);
    ops = h.app.get(OpsService);
  });
  afterAll(async () => {
    delete process.env.STORE_ALERT_EMAIL;
    // Four admin logins above: clear the login rate limit for the next suite.
    await resetTestRedis(h.redis);
    await h.close();
  });

  const failure = (jobName: string, attemptsMade: number, maxAttempts = 3) => ({
    queue: 'payments',
    jobName,
    jobId: `job-${attemptsMade}`,
    attemptsMade,
    maxAttempts,
    error: 'Stripe rejected sk_live_abc123 for jane@example.com\n    at stack frame',
  });

  it('a failure that will be retried emits nothing; the last attempt emits job.failed, redacted', () => {
    const seen: DomainEvent[] = [];
    const off = h.app.get(DomainEventsService).onAny((e) => {
      if (e.name === 'job.failed') seen.push(e);
    });
    try {
      expect(ops.reportJobFailure(failure('payments.reconcile', 1))).toBe(false);
      expect(seen).toHaveLength(0);
      expect(ops.reportJobFailure(failure('payments.reconcile', 3))).toBe(true);
      expect(seen).toHaveLength(1);
      const payload = seen[0]!.payload as { reason: string; attemptsMade: number };
      expect(payload.attemptsMade).toBe(3);
      expect(payload.reason).not.toContain('sk_live_abc123');
      expect(payload.reason).not.toContain('jane@');
      expect(payload.reason).not.toContain('stack frame');
    } finally {
      off();
    }
  });

  it('a job with one attempt is final on its first failure', () => {
    expect(ops.reportJobFailure(failure('imports.apply', 1, 1))).toBe(true);
  });

  it('alerts the operator once per job type per hour, however often it fails', async () => {
    process.env.STORE_ALERT_EMAIL = 'alerts@example.test';
    const jobName = `test.job-${RUN_TOKEN}`;
    ops.reportJobFailure(failure(jobName, 3));
    ops.reportJobFailure(failure(jobName, 3));
    ops.reportJobFailure(failure(jobName, 3));
    await vi.waitFor(async () => {
      const rows = await h.prisma.emailOutbox.findMany({
        where: { kind: 'alert', dedupeKey: { startsWith: `job_failed:payments:${jobName}:` } },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.subject).toContain('Background job failed');
      expect(rows[0]!.textBody).not.toContain('sk_live_abc123');
    });
  });

  it('caps long failure reasons', () => {
    expect(cleanReason('x'.repeat(2000)).length).toBeLessThanOrEqual(500);
  });

  it('shows queues, recent failures and the worker heartbeat to owner and admin only', async () => {
    await ops.recordHeartbeat();
    const owner = await createAdmin(h.prisma, 'OWNER');
    const res = await http(h.app)
      .get('/api/v1/ops/queues')
      .set('Cookie', await loginAdmin(h.app, owner.email))
      .expect(200);
    expect(res.body.worker.healthy).toBe(true);
    expect(res.body.queues.map((q: { queue: string }) => q.queue)).toContain('payments');
    for (const q of res.body.queues) {
      expect(q.counts).toHaveProperty('failed');
      for (const f of q.recentFailures) {
        expect(Object.keys(f).sort()).toEqual(['attemptsMade', 'failedAt', 'id', 'name', 'reason']);
      }
    }

    const admin = await createAdmin(h.prisma, 'ADMIN');
    await http(h.app)
      .get('/api/v1/ops/queues')
      .set('Cookie', await loginAdmin(h.app, admin.email))
      .expect(200);

    for (const role of ['STAFF', 'FULFILLMENT'] as const) {
      const user = await createAdmin(h.prisma, role);
      await http(h.app)
        .get('/api/v1/ops/queues')
        .set('Cookie', await loginAdmin(h.app, user.email))
        .expect(403);
    }
    await http(h.app).get('/api/v1/ops/queues').expect(401);
  });

  it('reports the worker unhealthy when its heartbeat is stale or missing', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const actor = {
      type: 'ADMIN' as const,
      id: owner.id,
      email: owner.email,
      role: 'OWNER' as const,
    };
    await h.redis.client.set(WORKER_HEARTBEAT_KEY, new Date(Date.now() - 5 * 60_000).toISOString());
    expect((await ops.queueStatus(actor)).worker.healthy).toBe(false);
    await h.redis.client.del(WORKER_HEARTBEAT_KEY);
    expect((await ops.queueStatus(actor)).worker).toEqual({ lastSeenAt: null, healthy: false });
  });
});
