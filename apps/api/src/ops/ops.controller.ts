import { Controller, Get, UseGuards } from '@nestjs/common';
import type { Actor } from '@pgautohub/shared';
import { AdminSessionGuard } from '../auth/guards/admin-session.guard';
import { PermissionsGuard } from '../auth/guards/permissions.guard';
import { CurrentActor, RequirePermission } from '../auth/decorators';
import { OpsService } from './ops.service';

/** Queue depths, recent failures and worker heartbeat. Checked here and in the service. */
@Controller('ops')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  @Get('queues')
  @RequirePermission('system:read')
  queues(@CurrentActor() actor: Actor) {
    return this.ops.queueStatus(actor);
  }
}
