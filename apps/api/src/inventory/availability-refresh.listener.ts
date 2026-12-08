import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@pgautohub/shared';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';

/** Ids per refresh job; matches the cap in refreshAvailabilityJobSchema. */
const BATCH = 1000;

/**
 * Turns "something that feeds availability changed" into a queued refresh.
 *
 * Listens for stock, price and product-status events and enqueues
 * `inventory.refresh-availability` for the affected variants. Events from one
 * tick are batched, so a sync apply that changes 1,500 levels queues two jobs,
 * not 1,500. If Redis is down the enqueue is logged and the 15-minute full
 * refresh catches up — the request that caused the event is never failed.
 */
@Injectable()
export class AvailabilityRefreshListener implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AvailabilityRefreshListener.name);
  private readonly variantIds = new Set<string>();
  private readonly productIds = new Set<string>();
  private scheduled = false;
  private destroyed = false;
  private readonly unsubscribe: Array<() => void> = [];

  constructor(
    private readonly events: DomainEventsService,
    private readonly queue: QueueService,
  ) {}

  onModuleInit(): void {
    const variant = (id: string) => this.add(this.variantIds, id);
    const product = (id: string) => this.add(this.productIds, id);
    this.unsubscribe.push(
      this.events.on('inventory.changed', (e) => variant(e.payload.variantId)),
      // M5: a reservation changes `reserved`, so what can be sold changes too.
      this.events.on('inventory.reserved', (e) => e.payload.variantIds.forEach(variant)),
      this.events.on('inventory.released', (e) => e.payload.variantIds.forEach(variant)),
      this.events.on('variant.price_changed', (e) => variant(e.payload.variantId)),
      this.events.on('variant.updated', (e) => variant(e.payload.variantId)),
      // A variant added from the admin needs its first snapshot row.
      this.events.on('variant.created', (e) => variant(e.payload.variantId)),
      this.events.on('product.created', (e) => product(e.payload.productId)),
      this.events.on('product.updated', (e) => product(e.payload.productId)),
      this.events.on('product.status_changed', (e) => product(e.payload.productId)),
    );
  }

  onModuleDestroy(): void {
    // A flush already scheduled must not reach a queue that is shutting down.
    this.destroyed = true;
    for (const off of this.unsubscribe) off();
  }

  private add(set: Set<string>, id: string): void {
    set.add(id);
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => void this.flush());
  }

  private async flush(): Promise<void> {
    this.scheduled = false;
    if (this.destroyed) return;
    const variantIds = [...this.variantIds];
    const productIds = [...this.productIds];
    this.variantIds.clear();
    this.productIds.clear();
    try {
      for (let i = 0; i < variantIds.length; i += BATCH) {
        await this.queue.enqueue(QUEUE_NAMES.inventory, JOB_NAMES.refreshAvailability, {
          variantIds: variantIds.slice(i, i + BATCH),
        });
      }
      for (let i = 0; i < productIds.length; i += BATCH) {
        await this.queue.enqueue(QUEUE_NAMES.inventory, JOB_NAMES.refreshAvailability, {
          productIds: productIds.slice(i, i + BATCH),
        });
      }
    } catch (err) {
      this.logger.warn(
        `Could not queue availability refresh (full refresh will catch up): ${String(err)}`,
      );
    }
  }
}
