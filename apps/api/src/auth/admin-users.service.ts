import { ConflictException, Injectable } from '@nestjs/common';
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

    const user = await this.prisma.adminUser.create({
      data: {
        email: input.email,
        passwordHash: await hashPassword(input.password),
        firstName: input.firstName ?? null,
        lastName: input.lastName ?? null,
        role: input.role,
      },
    });

    await this.audit.record({
      actor,
      action: 'admin.created',
      subjectType: 'admin_user',
      subjectId: user.id,
      after: { email: user.email, role: user.role, isActive: user.isActive },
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

    const before = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: targetUserId } });
    const after = await this.prisma.adminUser.update({
      where: { id: targetUserId },
      data: { isActive },
    });

    // Deactivation must take effect immediately, not at session expiry.
    if (!isActive) await this.sessions.destroyAllForUser('admin', targetUserId);

    await this.audit.record({
      actor,
      action: 'admin.active_changed',
      subjectType: 'admin_user',
      subjectId: targetUserId,
      before: { isActive: before.isActive },
      after: { isActive: after.isActive },
    });

    return toPublicAdminUser(after);
  }
}
