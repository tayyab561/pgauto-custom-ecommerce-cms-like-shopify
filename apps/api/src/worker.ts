import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import {
  JOB_NAMES,
  QUEUE_NAMES,
  systemActor,
  type AnalyzeImportJob,
  type ApplyImportJob,
  type CleanupOrphansJob,
  type GenerateDerivativesJob,
} from '@pgautohub/shared';
import { AppModule } from './app.module';
import { MediaService } from './media/media.service';
import { ImportService } from './catalog/import.service';

/**
 * Queue worker entrypoint (ADR 0001: same codebase, separate process).
 *
 * Runs the work that must never occupy a web request — image derivative
 * generation and CSV import analysis/apply. It boots the full Nest application
 * context so jobs use exactly the same services, permission checks, and audit
 * trail as HTTP callers.
 */
async function bootstrap(): Promise<void> {
  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });

  const media = app.get(MediaService);
  const imports = app.get(ImportService);

  const connection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
    maxRetriesPerRequest: null,
  });
  // One job at a time per queue: sharp is CPU-bound and this runs on a small
  // VPS, so parallelism here would starve the web process.
  const options = { connection, concurrency: 1 };

  const mediaWorker = new Worker(
    QUEUE_NAMES.media,
    async (job) => {
      switch (job.name) {
        case JOB_NAMES.generateDerivatives: {
          const { mediaAssetId } = job.data as GenerateDerivativesJob;
          const count = await media.generateDerivatives(mediaAssetId);
          return { derivatives: count };
        }
        case JOB_NAMES.cleanupOrphans: {
          const { olderThanHours, dryRun } = job.data as CleanupOrphansJob;
          return media.cleanupOrphans(olderThanHours, dryRun);
        }
        default:
          throw new Error(`Unknown media job: ${job.name}`);
      }
    },
    options,
  );

  const importWorker = new Worker(
    QUEUE_NAMES.imports,
    async (job) => {
      switch (job.name) {
        case JOB_NAMES.analyzeImport: {
          const { importRunId } = job.data as AnalyzeImportJob;
          const run = await imports.analyze(importRunId);
          return { totalRows: run.totalRows, errorCount: run.errorCount };
        }
        case JOB_NAMES.applyImport: {
          const { importRunId, actorId, actorEmail } = job.data as ApplyImportJob;
          // A queued job has no session, so it acts as the admin who requested
          // it when known, and as SYSTEM otherwise. Either way it is audited.
          const actor =
            actorId && actorEmail
              ? { type: 'ADMIN' as const, id: actorId, email: actorEmail, role: 'OWNER' as const }
              : systemActor('import-worker');
          const run = await imports.apply(importRunId, actor);
          return { createCount: run.createCount, updateCount: run.updateCount };
        }
        default:
          throw new Error(`Unknown import job: ${job.name}`);
      }
    },
    options,
  );

  for (const [name, worker] of [
    ['media', mediaWorker],
    ['imports', importWorker],
  ] as const) {
    worker.on('completed', (job) => logger.log(`${name}: ${job.name} ${job.id} completed`));
    worker.on('failed', (job, err) =>
      logger.error(`${name}: ${job?.name} ${job?.id} failed — ${err.message}`),
    );
  }

  logger.log(`Worker ready. Queues: ${Object.values(QUEUE_NAMES).join(', ')}`);

  const shutdown = async (): Promise<void> => {
    logger.log('Shutting down worker…');
    await Promise.all([mediaWorker.close(), importWorker.close()]);
    await connection.quit();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

void bootstrap();
