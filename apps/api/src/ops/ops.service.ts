import { Injectable, Logger } from '@nestjs/common';
import { QUEUE_NAMES, type Actor, type QueueName } from '@pgautohub/shared';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';
import { RedisService } from '../common/redis.service';
import { redact } from '../common/logger';

/** Redis key the worker refreshes while it runs. */
export const WORKER_HEARTBEAT_KEY = 'pgah:worker:heartbeat';
/** The worker writes every 30 s; older than this and it counts as gone. */
export const WORKER_STALE_AFTER_MS = 90_000;
const HEARTBEAT_TTL_SECONDS = 300;
/** Failure reasons are error messages: cap them for the alert and the admin view. */
const MAX_REASON_CHARS = 500;
const RECENT_FAILURES = 10;

export interface FailedJobInfo {
  queue: string;
  jobName: string;
  jobId: string | null;
  attemptsMade: number;
  /** The job's configured attempts (BullMQ `opts.attempts`, default 1). */
  maxAttempts: number;
  error: string;
}

export interface QueueHealth {
  queue: QueueName;
  counts: Record<string, number>;
  recentFailures: {
    id: string | null;
    name: string;
    reason: string;
    attemptsMade: number;
    failedAt: string | null;
  }[];
}

export interface OpsQueuesView {
  worker: { lastSeenAt: string | null; healthy: boolean };
  queues: QueueHealth[];
}

export function cleanReason(error: string): string {
  const firstLine = error.split('\n', 1)[0] ?? '';
  const text = redact(firstLine);
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
}

/**
 * Background-job visibility (pre-launch pass).
 *
 * Before, a job that failed its last attempt was one log line in the worker,
 * and a dead worker was noticed only when orders stopped getting emails.
 * Now: a final failure emits `job.failed` (EmailService turns it into an
 * operator alert, at most one per job type per hour), the worker leaves a
 * heartbeat in Redis, and owners/admins can read both plus queue depths at
 * `GET /api/v1/ops/queues`. Job payloads are never shown: failure reason,
 * name and id are enough to find the run, order or email in the admin.
 */
@Injectable()
export class OpsService {
  private readonly logger = new Logger('Jobs');

  constructor(
    private readonly authz: AuthzService,
    private readonly queues: QueueService,
    private readonly redis: RedisService,
    private readonly events: DomainEventsService,
  ) {}

  /** Called by the worker on every BullMQ `failed` event; acts only on the last attempt. */
  reportJobFailure(info: FailedJobInfo): boolean {
    const reason = cleanReason(info.error);
    const final = info.attemptsMade >= Math.max(1, info.maxAttempts);
    const label = `${info.queue}: ${info.jobName} ${info.jobId ?? '?'}`;
    if (!final) {
      this.logger.warn(
        `${label} failed attempt ${info.attemptsMade}/${info.maxAttempts}, will retry: ${reason}`,
      );
      return false;
    }
    this.logger.error(`${label} failed for good after ${info.attemptsMade} attempt(s): ${reason}`);
    this.events.emit('job.failed', {
      queue: info.queue,
      jobName: info.jobName,
      jobId: info.jobId,
      attemptsMade: info.attemptsMade,
      reason,
    });
    return true;
  }

  async recordHeartbeat(now = new Date()): Promise<void> {
    await this.redis.client.set(
      WORKER_HEARTBEAT_KEY,
      now.toISOString(),
      'EX',
      HEARTBEAT_TTL_SECONDS,
    );
  }

  async queueStatus(actor: Actor, now = new Date()): Promise<OpsQueuesView> {
    this.authz.require(actor, 'system:read');
    const beat = await this.redis.client.get(WORKER_HEARTBEAT_KEY);
    const lastSeen = beat ? new Date(beat) : null;
    const healthy =
      lastSeen !== null && !Number.isNaN(lastSeen.getTime())
        ? now.getTime() - lastSeen.getTime() <= WORKER_STALE_AFTER_MS
        : false;

    const queues = await Promise.all(
      Object.values(QUEUE_NAMES).map(async (name): Promise<QueueHealth> => {
        const queue = this.queues.queue(name);
        const [counts, failed] = await Promise.all([
          queue.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed'),
          queue.getFailed(0, RECENT_FAILURES - 1),
        ]);
        return {
          queue: name,
          counts,
          recentFailures: failed.map((job) => ({
            id: job.id ?? null,
            name: job.name,
            reason: cleanReason(job.failedReason ?? ''),
            attemptsMade: job.attemptsMade,
            failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
          })),
        };
      }),
    );
    return { worker: { lastSeenAt: lastSeen?.toISOString() ?? null, healthy }, queues };
  }
}
