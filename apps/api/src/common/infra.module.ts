import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service';
import { RedisService } from './redis.service';
import { AuthzService } from './authz.service';
import { DomainEventsService } from './domain-events.service';

@Global()
@Module({
  providers: [PrismaService, RedisService, AuthzService, DomainEventsService],
  exports: [PrismaService, RedisService, AuthzService, DomainEventsService],
})
export class InfraModule {}
