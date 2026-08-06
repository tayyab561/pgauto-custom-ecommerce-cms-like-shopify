import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuditService } from './audit.service';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { RequirePermission } from '../auth/decorators';

@Controller('audit-logs')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermission('audit:read')
  list(@Query('subjectType') subjectType?: string, @Query('subjectId') subjectId?: string) {
    if (subjectType && subjectId) return this.audit.listForSubject(subjectType, subjectId);
    return this.audit.list();
  }
}
