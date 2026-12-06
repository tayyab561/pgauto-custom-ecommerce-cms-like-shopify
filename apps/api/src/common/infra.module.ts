import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';
import { AuthzService } from './authz.service';
import { DomainEventsService } from './domain-events.service';
import { StorageService } from './storage.service';
import { QueueService } from './queue.service';
import { JobActorService } from './job-actor.service';
import { StoreIdentityService } from './store-identity.service';

@Global()
@Module({
  providers: [
    PrismaService,
    RedisService,
    AuthzService,
    DomainEventsService,
    StorageService,
    QueueService,
    JobActorService,
    StoreIdentityService,
  ],
  exports: [
    PrismaService,
    RedisService,
    AuthzService,
    DomainEventsService,
    StorageService,
    QueueService,
    JobActorService,
    StoreIdentityService,
  ],
})
export class InfraModule {}
