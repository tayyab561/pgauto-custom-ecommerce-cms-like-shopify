import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';
import { AuthzService } from './authz.service';
import { DomainEventsService } from './domain-events.service';
import { StorageService } from './storage.service';
import { QueueService } from './queue.service';

@Global()
@Module({
  providers: [
    PrismaService,
    RedisService,
    AuthzService,
    DomainEventsService,
    StorageService,
    QueueService,
  ],
  exports: [
    PrismaService,
    RedisService,
    AuthzService,
    DomainEventsService,
    StorageService,
    QueueService,
  ],
})
export class InfraModule {}
