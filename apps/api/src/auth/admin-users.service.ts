import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Actor, CreateAdminUserInput } from '@pgautohub/shared';
import { hashPassword } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { SessionService } from './session.service';
import { type PublicAdminUser, toPublicAdminUser } from './admin-auth.service';

/**
 * Managing admin accounts is owner-only (`admin_user:write`). The permission
 * check lives here, in the service, not merely on the controller — see
 * AuthzService for why.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    private readonly events: DomainEventsService,
  ) {}

  async list(actor: Actor): Promise<PublicAdminUser[]> {
    this.authz.require(actor, 'admin_user:read');
    const users = await this.prisma.adminUser.findMany({ orderBy: { createdAt: 'asc' } });
    return users.map(toPublicAdminUser);
  }

  async create(actor: Actor, input: CreateAdminUserInput): Promise<PublicAdminUser> {
    this.authz.require(actor, 'admin_user:write');

    const existing = await this.prisma.adminUser.findUnique({ where: { email: input.email } });
    if (existing) throw new ConflictException('An admin with that email already exists');

    const passwordHash = await hashPassword(input.password);
    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.adminUser.create({
        data: {
          email: input.email,
          passwordHash,
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
          role: input.role,
        },
      });
      await this.audit.record(
        {
          actor,
          action: 'admin.created',
          subjectType: 'admin_user',
          subjectId: created.id,
          after: { email: created.email, role: created.role, isActive: created.isActive },
        },
        tx,
      );
      return created;
    });
    this.events.emit('admin.created', {
      adminUserId: user.id,
      email: user.email,
      role: user.role,
    });

    return toPublicAdminUser(user);
  }

  async setActive(actor: Actor, targetUserId: string, isActive: boolean): Promise<PublicAdminUser> {
    this.authz.require(actor, 'admin_user:write');

    // Deactivating yourself is how a store ends up with no one able to sign in.
    if (!isActive && actor.type === 'ADMIN' && actor.id === targetUserId) {
      throw new BadRequestException('You cannot deactivate your own account');
    }

    const { before, after } = await this.prisma.$transaction(async (tx) => {
      const before = await tx.adminUser.findUnique({ where: { id: targetUserId } });
      if (!before) throw new NotFoundException('Admin user not found');

      if (!isActive && before.role === 'OWNER' && before.isActive) {
        // Locks the active owners' rows so two concurrent deactivations
        // cannot each see "one other owner left" and remove both.
        const owners = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM admin_users WHERE role = 'OWNER' AND is_active = true FOR UPDATE`;
        if (owners.length <= 1) {
          throw new BadRequestException('Cannot deactivate the last active owner');
        }
      }

      const after = await tx.adminUser.update({
        where: { id: targetUserId },
        data: { isActive },
      });
      await this.audit.record(
        {
          actor,
          action: 'admin.active_changed',
          subjectType: 'admin_user',
          subjectId: targetUserId,
          before: { isActive: before.isActive },
          after: { isActive: after.isActive },
        },
        tx,
      );
      return { before, after };
    });

    // Deactivation must take effect immediately, not at session expiry.
    if (!isActive) await this.sessions.destroyAllForUser('admin', targetUserId);

    if (before.isActive !== after.isActive) {
      this.events.emit('admin.active_changed', {
        adminUserId: targetUserId,
        isActive: after.isActive,
      });
    }

    return toPublicAdminUser(after);
  }
}
