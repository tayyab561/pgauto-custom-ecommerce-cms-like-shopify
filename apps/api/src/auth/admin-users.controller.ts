import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import {
  createAdminUserSchema,
  setAdminActiveSchema,
  type Actor,
  type CreateAdminUserInput,
  type SetAdminActiveInput,
} from '@pgautohub/shared';
import { ZodBody } from '../common/zod-body.pipe';
import { AdminUsersService } from './admin-users.service';
import { AdminSessionGuard } from './guards/admin-session.guard';
import { PermissionsGuard } from './guards/permissions.guard';
import { CurrentActor, RequirePermission } from './decorators';

@Controller('admin-users')
@UseGuards(AdminSessionGuard, PermissionsGuard)
export class AdminUsersController {
  constructor(private readonly adminUsers: AdminUsersService) {}

  @Get()
  @RequirePermission('admin_user:read')
  list(@CurrentActor() actor: Actor) {
    return this.adminUsers.list(actor);
  }

  @Post()
  @RequirePermission('admin_user:write')
  create(
    @CurrentActor() actor: Actor,
    @Body(new ZodBody(createAdminUserSchema)) body: CreateAdminUserInput,
  ) {
    return this.adminUsers.create(actor, body);
  }

  @Patch(':id/active')
  @RequirePermission('admin_user:write')
  setActive(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body(new ZodBody(setAdminActiveSchema)) body: SetAdminActiveInput,
  ) {
    return this.adminUsers.setActive(actor, id, body.isActive);
  }
}
