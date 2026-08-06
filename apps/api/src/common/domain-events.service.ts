import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { DomainEvent, DomainEventMap, DomainEventName } from '@pgautohub/shared';

/**
 * In-process domain event bus. Every service-layer write emits here
 * (CLAUDE.md standing rule).
 *
 * Deliberately in-process for now: this is the seam that later routes events
 * to BullMQ for search indexing, feed regeneration, and webhooks (M4+). Having
 * services emit from day one means adding those consumers never requires
 * touching the services themselves.
 */
@Injectable()
export class DomainEventsService {
  private readonly emitter = new EventEmitter();
  private readonly logger = new Logger(DomainEventsService.name);

  emit<K extends DomainEventName>(name: K, payload: DomainEventMap[K]): void {
    const event: DomainEvent<K> = { name, payload, occurredAt: new Date() };
    this.logger.debug(`${name} ${JSON.stringify(payload)}`);
    this.emitter.emit(name, event);
    this.emitter.emit('*', event);
  }

  on<K extends DomainEventName>(name: K, handler: (event: DomainEvent<K>) => void): () => void {
    this.emitter.on(name, handler as (event: DomainEvent) => void);
    return () => this.emitter.off(name, handler as (event: DomainEvent) => void);
  }

  /** Subscribe to every event — used by tests and, later, the outbox worker. */
  onAny(handler: (event: DomainEvent) => void): () => void {
    this.emitter.on('*', handler);
    return () => this.emitter.off('*', handler);
  }
}
