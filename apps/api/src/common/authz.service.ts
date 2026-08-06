import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { type Actor, type Permission, describeActor, roleHasPermission } from '@pgautohub/shared';

/**
 * The single place a permission decision is made.
 *
 * Services call `require()` before every write. Controllers may additionally
 * declare a permission for early rejection, but the service check is the one
 * that counts: a controller guard alone would be bypassed by queue workers,
 * CSV importers, and scripts, which never pass through HTTP.
 */
@Injectable()
export class AuthzService {
  private readonly logger = new Logger(AuthzService.name);

  can(actor: Actor, permission: Permission): boolean {
    switch (actor.type) {
      case 'ADMIN':
        return roleHasPermission(actor.role, permission);
      case 'SYSTEM':
        // Background jobs act with full authority; `reason` is audited.
        return true;
      case 'CUSTOMER':
        // Customers never hold admin permissions. Their own-resource access is
        // enforced by ownership checks in the relevant service, not here.
        return false;
    }
  }

  require(actor: Actor, permission: Permission): void {
    if (this.can(actor, permission)) return;

    this.logger.warn(`Denied ${permission} to ${describeActor(actor)}`);
    // The message names the permission but never whether the subject exists —
    // authorization failures must not become an existence oracle.
    throw new ForbiddenException(`Missing required permission: ${permission}`);
  }
}
