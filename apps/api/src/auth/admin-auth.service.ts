import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AdminUser } from '@pgautohub/db';
import {
  type AdminActor,
  type AdminRole,
  type RequestContext,
  generateTotpSecret,
  hashPassword,
  needsRehash,
  totpUri,
  verifyPassword,
  verifyTotp,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { SessionService } from './session.service';

export interface LoginResult {
  status: 'authenticated' | 'totp_required';
  sessionToken?: string;
  challengeToken?: string;
  user?: PublicAdminUser;
}

export interface PublicAdminUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: AdminRole;
  totpEnabled: boolean;
}

const CHALLENGE_TTL_SECONDS = 5 * 60;
const RECOVERY_CODE_COUNT = 10;

export function toPublicAdminUser(user: AdminUser): PublicAdminUser {
  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    role: user.role,
    totpEnabled: user.totpEnabledAt !== null,
  };
}

@Injectable()
export class AdminAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  async login(email: string, password: string, ctx: RequestContext = {}): Promise<LoginResult> {
    const user = await this.prisma.adminUser.findUnique({ where: { email } });

    // Hash even when the user is absent so a missing account and a wrong
    // password take the same time — otherwise response timing enumerates users.
    const storedHash = user?.passwordHash ?? DUMMY_HASH;
    const passwordOk = await verifyPassword(storedHash, password);

    if (!user || !passwordOk) {
      this.events.emit('admin.login_failed', { email, reason: 'credentials', ip: ctx.ip });
      throw new UnauthorizedException('Invalid email or password');
    }
    if (!user.isActive) {
      this.events.emit('admin.login_failed', { email, reason: 'inactive', ip: ctx.ip });
      // Same message as bad credentials: a deactivated account should not be
      // distinguishable from a nonexistent one.
      throw new UnauthorizedException('Invalid email or password');
    }

    if (needsRehash(user.passwordHash)) {
      await this.prisma.adminUser.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(password) },
      });
    }

    if (user.totpEnabledAt && user.totpSecret) {
      const challengeToken = randomUUID();
      await this.redis.client.set(
        this.challengeKey(challengeToken),
        user.id,
        'EX',
        CHALLENGE_TTL_SECONDS,
      );
      return { status: 'totp_required', challengeToken };
    }

    return this.completeLogin(user, ctx);
  }

  /** Second step of login: a TOTP code or a single-use recovery code. */
  async completeTotpChallenge(
    challengeToken: string,
    code: string,
    ctx: RequestContext = {},
  ): Promise<LoginResult> {
    const key = this.challengeKey(challengeToken);
    const userId = await this.redis.client.get(key);
    if (!userId) throw new UnauthorizedException('Challenge expired — sign in again');

    const user = await this.prisma.adminUser.findUnique({ where: { id: userId } });
    if (!user?.isActive || !user.totpSecret) {
      throw new UnauthorizedException('Challenge expired — sign in again');
    }

    const accepted =
      verifyTotp(user.totpSecret, code) || (await this.consumeRecoveryCode(user.id, code));

    if (!accepted) {
      this.events.emit('admin.login_failed', { email: user.email, reason: 'totp', ip: ctx.ip });
      throw new UnauthorizedException('Invalid authenticator code');
    }

    // One challenge, one use.
    await this.redis.client.del(key);
    return this.completeLogin(user, ctx);
  }

  private async completeLogin(user: AdminUser, ctx: RequestContext): Promise<LoginResult> {
    const sessionToken = await this.sessions.create('admin', user.id);
    await this.prisma.adminUser.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    const actor = this.actorFor(user, ctx);
    await this.audit.record({
      actor,
      action: 'admin.logged_in',
      subjectType: 'admin_user',
      subjectId: user.id,
    });
    this.events.emit('admin.logged_in', { adminUserId: user.id, email: user.email, ip: ctx.ip });

    return { status: 'authenticated', sessionToken, user: toPublicAdminUser(user) };
  }

  async logout(actor: AdminActor, sessionToken: string): Promise<void> {
    await this.sessions.destroy('admin', sessionToken);
    await this.audit.record({
      actor,
      action: 'admin.logged_out',
      subjectType: 'admin_user',
      subjectId: actor.id,
    });
    this.events.emit('admin.logged_out', { adminUserId: actor.id });
  }

  async changePassword(
    actor: AdminActor,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: actor.id } });
    if (!(await verifyPassword(user.passwordHash, currentPassword))) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    await this.prisma.adminUser.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(newPassword) },
    });
    // A password change must end every other session — that is the point of it.
    await this.sessions.destroyAllForUser('admin', user.id);

    await this.audit.record({
      actor,
      action: 'admin.password_changed',
      subjectType: 'admin_user',
      subjectId: user.id,
    });
    this.events.emit('admin.password_changed', { adminUserId: user.id });
  }

  /** Step 1 of enrolment: hand back a secret, not yet active. */
  async beginTotpEnrolment(actor: AdminActor): Promise<{ secret: string; uri: string }> {
    const secret = generateTotpSecret();
    await this.prisma.adminUser.update({
      where: { id: actor.id },
      data: { totpSecret: secret, totpEnabledAt: null },
    });
    return {
      secret,
      uri: totpUri({ secret, accountName: actor.email, issuer: 'PG AutoHub' }),
    };
  }

  /** Step 2: prove the authenticator works before 2FA starts gating logins. */
  async confirmTotpEnrolment(
    actor: AdminActor,
    code: string,
  ): Promise<{ recoveryCodes: string[] }> {
    const user = await this.prisma.adminUser.findUniqueOrThrow({ where: { id: actor.id } });
    if (!user.totpSecret) throw new UnauthorizedException('Start enrolment first');
    if (!verifyTotp(user.totpSecret, code)) {
      throw new UnauthorizedException('Invalid authenticator code');
    }

    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
      randomBytes(5).toString('hex').toUpperCase(),
    );

    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id: user.id },
        data: { totpEnabledAt: new Date() },
      });
      await tx.adminRecoveryCode.deleteMany({ where: { adminUserId: user.id } });
      await tx.adminRecoveryCode.createMany({
        data: codes.map((code) => ({
          adminUserId: user.id,
          codeHash: hashRecoveryCode(code),
        })),
      });
    });

    await this.audit.record({
      actor,
      action: 'admin.totp_enabled',
      subjectType: 'admin_user',
      subjectId: user.id,
    });
    this.events.emit('admin.totp_enabled', { adminUserId: user.id });

    // Shown once; only hashes are retained.
    return { recoveryCodes: codes };
  }

  async disableTotp(actor: AdminActor, targetUserId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id: targetUserId },
        data: { totpSecret: null, totpEnabledAt: null },
      });
      await tx.adminRecoveryCode.deleteMany({ where: { adminUserId: targetUserId } });
    });
    await this.sessions.destroyAllForUser('admin', targetUserId);

    await this.audit.record({
      actor,
      action: 'admin.totp_disabled',
      subjectType: 'admin_user',
      subjectId: targetUserId,
    });
    this.events.emit('admin.totp_disabled', { adminUserId: targetUserId });
  }

  private async consumeRecoveryCode(adminUserId: string, code: string): Promise<boolean> {
    const normalized = code.trim().toUpperCase().replace(/\s+/g, '');
    const candidateHash = hashRecoveryCode(normalized);

    // Atomic claim: updateMany with used_at IS NULL means two concurrent
    // requests cannot both spend the same code.
    const claimed = await this.prisma.adminRecoveryCode.updateMany({
      where: { adminUserId, codeHash: candidateHash, usedAt: null },
      data: { usedAt: new Date() },
    });
    return claimed.count === 1;
  }

  actorFor(user: AdminUser, ctx: RequestContext = {}): AdminActor {
    return {
      type: 'ADMIN',
      id: user.id,
      email: user.email,
      role: user.role,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    };
  }

  private challengeKey(token: string): string {
    return `totp_challenge:${createHash('sha256').update(token).digest('hex')}`;
  }
}

/**
 * Recovery codes are high-entropy (40 bits, single use, rate limited), so a
 * fast hash is appropriate here — unlike passwords, they are not guessable by
 * dictionary attack, and login must stay responsive.
 */
function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * A real argon2id hash of a random value. Verifying against it for unknown
 * accounts keeps failed-login timing constant.
 */
const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$KqNlMBfmDU3xNPMYYSJPJPWiKMFmBHqZUmVCCG2lVvQ';
