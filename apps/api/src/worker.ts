import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { DEFAULT_ORPHAN_MEDIA_HOURS, JOB_NAMES, QUEUE_NAMES } from '@pgautohub/shared';
import { AppModule } from './app.module';
import { JobDispatcherService } from './jobs/job-dispatcher.service';
import { QueueService } from './common/queue.service';

/**
 * Queue worker entrypoint (ADR 0001: same codebase, separate process).
 *
 * Runs the work that must never occupy a web request — image derivative
 * generation, CSV import analysis/apply, supplier sync (dry run, apply,
 * rollback), availability refresh, reservation expiry, payment reconcile
 * (refunds, voids, tax records and reversals), transactional email, the
 * GMC feed, and scheduled cleanup. It boots the
 * full Nest application context so jobs use exactly the same services,
 * permission checks, and audit trail as HTTP callers. Payload validation and
 * actor resolution live in JobDispatcherService.
 */
async function bootstrap(): Promise<void> {
  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  const dispatcher = app.get(JobDispatcherService);
  const queues = app.get(QueueService);

  const connection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    maxRetriesPerRequest: null,
  });
  // One job at a time per queue: sharp is CPU-bound and this runs on a small
  // VPS, so parallelism here would starve the web process.
  const options = { connection, concurrency: 1 };

  const workers = [
    QUEUE_NAMES.media,
    QUEUE_NAMES.imports,
    QUEUE_NAMES.inventory,
    QUEUE_NAMES.supplierSync,
    QUEUE_NAMES.payments,
    QUEUE_NAMES.email,
    QUEUE_NAMES.feeds,
  ].map(
    (queueName) =>
      new Worker(queueName, async (job) => dispatcher.dispatch(job.name, job.data), options),
  );

  for (const worker of workers) {
    worker.on('completed', (job) => logger.log(`${worker.name}: ${job.name} ${job.id} completed`));
    worker.on('failed', (job, err) =>
      logger.error(`${worker.name}: ${job?.name} ${job?.id} failed — ${err.message}`),
    );
  }

  // Daily orphan-media cleanup. Upserted, so restarting the worker never
  // creates a second schedule. The age threshold is deliberately long: an
  // unattached image may be a library asset waiting for a product.
  const olderThanHours = Number(
    process.env.MEDIA_ORPHAN_CLEANUP_HOURS ?? DEFAULT_ORPHAN_MEDIA_HOURS,
  );
  await queues.schedule(
    QUEUE_NAMES.media,
    'daily-orphan-media-cleanup',
    { pattern: '30 3 * * *' },
    JOB_NAMES.cleanupOrphans,
    { olderThanHours, dryRun: false },
  );

  // Availability safety net (M4): targeted refreshes are queued on every
  // stock/price/status change; this full rebuild every 15 minutes repairs
  // anything a lost enqueue missed. One more runs now, so a fresh deploy or
  // a re-seeded database has snapshots before the first quarter-hour.
  await queues.schedule(
    QUEUE_NAMES.inventory,
    'availability-full-refresh',
    { pattern: '*/15 * * * *' },
    JOB_NAMES.refreshAvailability,
    {},
  );
  await queues.enqueue(QUEUE_NAMES.inventory, JOB_NAMES.refreshAvailability, {});

  // Reservation expiry (M5): checkout holds lapse after 15 minutes and unpaid
  // orders are cancelled after their payment window; both give stock back.
  await queues.schedule(
    QUEUE_NAMES.inventory,
    'release-expired-reservations',
    { pattern: '* * * * *' },
    JOB_NAMES.releaseExpiredReservations,
    {},
  );

  // Payments reconcile (M6): sends pending refunds, voids the payments of
  // orders the sweep cancelled, records paid orders with Stripe Tax. Also
  // queued right after a webhook that needs it; this is the catch-up.
  await queues.schedule(
    QUEUE_NAMES.payments,
    'payments-reconcile',
    { pattern: '* * * * *' },
    JOB_NAMES.reconcilePayments,
    {},
  );

  // Transactional email (M7): delivers the outbox — order confirmations,
  // supplier work orders, shipping and refund notices, account links,
  // operator alerts. Also queued right after each write that adds mail.
  await queues.schedule(
    QUEUE_NAMES.email,
    'email-send',
    { pattern: '* * * * *' },
    JOB_NAMES.sendEmails,
    {},
  );

  // GMC feed (M9): rebuilt a minute after catalog/availability changes (see
  // GmcFeedListener); this hourly run catches what no event announces, such
  // as a product reaching its publish time.
  await queues.schedule(
    QUEUE_NAMES.feeds,
    'gmc-feed-hourly',
    { pattern: '7 * * * *' },
    JOB_NAMES.generateGmcFeed,
    { trigger: 'schedule', actorId: null },
  );

  logger.log(`Worker ready. Queues: ${Object.values(QUEUE_NAMES).join(', ')}`);

  const shutdown = async (): Promise<void> => {
    logger.log('Shutting down worker…');
    await Promise.all(workers.map((worker) => worker.close()));
    await connection.quit();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

void bootstrap();
