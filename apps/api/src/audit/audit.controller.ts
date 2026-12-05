import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { auditLogQuerySchema, type Actor, type AuditLogQuery } from '@pgautohub/shared';
import { AuditService } from './audit.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';
import { ZodQuery } from '../common/zod-body.pipe';

@Controller('audit-logs')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermission('audit:read')
  list(
    @CurrentActor() actor: Actor,
    @Query(new ZodQuery(auditLogQuerySchema)) query: AuditLogQuery,
  ) {
    if (query.subjectType && query.subjectId) {
      return this.audit.listForSubject(actor, query.subjectType, query.subjectId);
    }
    return this.audit.list(actor);
  }
}
