import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Permission } from '@pgautohub/shared';
import { AuthzService } from '../../common/authz.service';
import { PERMISSIONS_KEY } from '../decorators';
import type { AuthenticatedRequest } from '../auth.types';

/** Early rejection for routes declaring @RequirePermission. Services re-check. */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authz: AuthzService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const actor = request.actor;
    if (!actor) return false;

    for (const permission of required) this.authz.require(actor, permission);
    return true;
  }
}
