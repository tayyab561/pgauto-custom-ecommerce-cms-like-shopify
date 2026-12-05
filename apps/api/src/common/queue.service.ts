import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { QUEUE_NAMES, type JobPayloadMap, type QueueName } from '@pgautohub/shared';

/**
 * BullMQ producers. Consumers live in the worker process (`src/worker.ts`),
 * which shares this codebase but runs separately, so a slow image resize or a
 * 5,000-row import can never occupy a web request (CLAUDE.md).
 */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly connection: IORedis;
  private readonly queues = new Map<QueueName, Queue>();

  constructor() {
    this.connection = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
      // BullMQ requires this to be null: it blocks on reads indefinitely.
      maxRetriesPerRequest: null,
    });
  }

  queue(name: QueueName): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.connection });
      this.queues.set(name, queue);
    }
    return queue;
  }

  async enqueue<K extends keyof JobPayloadMap>(
    queueName: QueueName,
    jobName: K,
    payload: JobPayloadMap[K],
  ): Promise<string | undefined> {
    const job = await this.queue(queueName).add(jobName as string, payload, {
      attempts: 3,
      // Transient failures (a restarting MinIO, a locked row) resolve on retry;
      // exponential backoff avoids hammering whatever is already struggling.
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { count: 200 },
      removeOnFail: { count: 500 },
    });
    this.logger.debug(`Enqueued ${String(jobName)} (${job.id}) on ${queueName}`);
    return job.id;
  }

  async counts(queueName: QueueName) {
    return this.queue(queueName).getJobCounts();
  }

  async onModuleDestroy(): Promise<void> {
    for (const queue of this.queues.values()) await queue.close();
    await this.connection.quit();
  }
}

export { QUEUE_NAMES };
