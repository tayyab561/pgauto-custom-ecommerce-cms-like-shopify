import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@pgautohub/shared';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';

/** Changes are gathered into one generation per minute. */
const WINDOW_MS = 60_000;
/** Runs a little after its window closes, behind the availability refresh. */
const SETTLE_MS = 5_000;

/**
 * Turns "what the feed says may have changed" into a queued generation.
 *
 * `availability.changed` is the main signal: the refresh job emits it only
 * for snapshots that moved, so the feed follows the product pages within a
 * minute or two. Catalog edits (title, description, status, images) don't
 * always move a snapshot, so those events queue one too. Every change in a
 * one-minute window shares a job id: a burst of 1,500 events is one build.
 * A change that lands while that build runs falls into the next window's
 * job, so it is never lost. The hourly schedule catches anything else
 * (a scheduled product reaching its publish time, a category rename).
 */
@Injectable()
export class GmcFeedListener implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GmcFeedListener.name);
  private readonly unsubscribe: Array<() => void> = [];
  private scheduled = false;
  private destroyed = false;

  constructor(
    private readonly events: DomainEventsService,
    private readonly queue: QueueService,
  ) {}

  onModuleInit(): void {
    const poke = () => this.poke();
    this.unsubscribe.push(
      this.events.on('availability.changed', poke),
      this.events.on('product.updated', poke),
      this.events.on('product.status_changed', poke),
      this.events.on('product.deleted', poke),
      this.events.on('variant.updated', poke),
      this.events.on('variant.created', poke),
      this.events.on('variant.deleted', poke),
      this.events.on('media.derivatives_ready', poke),
    );
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    for (const off of this.unsubscribe) off();
  }

  private poke(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => void this.flush());
  }

  private async flush(): Promise<void> {
    this.scheduled = false;
    if (this.destroyed) return;
    const now = Date.now();
    const window = Math.floor(now / WINDOW_MS);
    try {
      await this.queue.enqueue(
        QUEUE_NAMES.feeds,
        JOB_NAMES.generateGmcFeed,
        { trigger: 'change', actorId: null },
        { jobId: `gmc-feed-change-${window}`, delay: (window + 1) * WINDOW_MS - now + SETTLE_MS },
      );
    } catch (err) {
      this.logger.warn(
        `Could not queue feed generation (hourly run will catch up): ${String(err)}`,
      );
    }
  }
}
