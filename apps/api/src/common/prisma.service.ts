import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@pgautohub/db';

export interface QueryEvent {
  query: string;
  params: string;
  duration: number;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({
      // Query events are what the N+1 assertions in the test suite count.
      // Off by default: emitting an event per statement is not free.
      log: process.env.PRISMA_LOG_QUERIES === '1' ? [{ emit: 'event', level: 'query' }] : [],
    });
  }

  /**
   * Subscribes to executed statements. Returns an unsubscribe function.
   * Only active when PRISMA_LOG_QUERIES=1.
   */
  onQuery(handler: (event: QueryEvent) => void): () => void {
    const emitter = this as unknown as {
      $on: (event: 'query', cb: (e: QueryEvent) => void) => void;
      $off?: (event: 'query', cb: (e: QueryEvent) => void) => void;
    };
    emitter.$on('query', handler);
    return () => emitter.$off?.('query', handler);
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
