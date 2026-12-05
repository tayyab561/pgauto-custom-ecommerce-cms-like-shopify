import {
  BadRequestException,
  ConflictException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Prisma } from '@pgautohub/db';
import type {
  CustomerActor,
  CustomerLoginInput,
  CustomerRegisterInput,
  RequestContext,
} from '@pgautohub/shared';
import { hashPassword, verifyPassword } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { SessionService } from './session.service';
import { EmailService } from '../email/email.service';
import { queueEmail } from '../email/email-outbox';
import { emailVerificationEmail, passwordResetEmail } from '../email/email-templates';
import { storefrontUrl } from '../email/email-config';

/** A reset link works for an hour; a verification link for two days. */
export const PASSWORD_RESET_MINUTES = 60;
export const EMAIL_VERIFICATION_HOURS = 48;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const invalidToken = () =>
  new BadRequestException({
    statusCode: 400,
    code: 'TOKEN_INVALID',
    message: 'This link is invalid or has expired',
  });

export interface PublicCustomer {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
}

/**
 * Storefront authentication. Deliberately a separate service, guard, cookie,
 * and Redis namespace from admin auth (ADR 0003) — a customer credential must
 * never be one bug away from admin access.
 */
@Injectable()
export class CustomerAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
    private readonly email: EmailService,
  ) {}

  async register(
    input: CustomerRegisterInput,
    ctx: RequestContext = {},
  ): Promise<{ sessionToken: string; customer: PublicCustomer }> {
    const existing = await this.prisma.customer.findUnique({ where: { email: input.email } });
    if (existing) {
      // Registration inherently reveals that an email is taken; there is no way
      // to avoid it without silently discarding signups.
      throw new ConflictException('An account with that email already exists');
    }

    const passwordHash = await hashPassword(input.password);
    const { customer, emailId } = await this.prisma.$transaction(async (tx) => {
      const created = await tx.customer.create({
        data: {
          email: input.email,
          passwordHash,
          firstName: input.firstName ?? null,
          lastName: input.lastName ?? null,
        },
      });
      await this.audit.record(
        {
          actor: this.actorFor(created, ctx),
          action: 'customer.registered',
          subjectType: 'customer',
          subjectId: created.id,
        },
        tx,
      );
      // M7: ask them to confirm the address, in the same transaction.
      const queued = await this.issueVerification(tx, created);
      return { customer: created, emailId: queued };
    });

    const sessionToken = await this.sessions.create('customer', customer.id);
    this.events.emit('customer.registered', { customerId: customer.id, email: customer.email });
    if (emailId) {
      this.events.emit('customer.verification_requested', { customerId: customer.id });
      await this.email.enqueueSend();
    }

    return { sessionToken, customer: toPublicCustomer(customer) };
  }

  async login(
    input: CustomerLoginInput,
    ctx: RequestContext = {},
  ): Promise<{ sessionToken: string; customer: PublicCustomer }> {
    const customer = await this.prisma.customer.findUnique({ where: { email: input.email } });

    const storedHash = customer?.passwordHash ?? DUMMY_HASH;
    const passwordOk = await verifyPassword(storedHash, input.password);

    // A soft-deleted account must behave exactly like a nonexistent one.
    if (!customer || !passwordOk || customer.deletedAt !== null) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const sessionToken = await this.sessions.create('customer', customer.id);
    this.events.emit('customer.logged_in', {
      customerId: customer.id,
      email: customer.email,
      ip: ctx.ip,
    });

    return { sessionToken, customer: toPublicCustomer(customer) };
  }

  async logout(actor: CustomerActor, sessionToken: string): Promise<void> {
    await this.sessions.destroy('customer', sessionToken);
    this.events.emit('customer.logged_out', { customerId: actor.id });
  }

  // -------------------------------------------------------------------------
  // M7 — password reset and email verification (emailed one-time tokens)
  // -------------------------------------------------------------------------

  /**
   * Emails a reset link if the address belongs to an account. The answer is
   * the same either way (the route returns 202), so it can't be used to find
   * out who has an account. Earlier unused links stop working.
   */
  async requestPasswordReset(email: string): Promise<void> {
    const customer = await this.prisma.customer.findUnique({ where: { email } });
    if (!customer || customer.deletedAt !== null) return;
    const emailId = await this.prisma.$transaction(async (tx) => {
      await tx.customerToken.updateMany({
        where: { customerId: customer.id, purpose: 'PASSWORD_RESET', usedAt: null },
        data: { usedAt: new Date() },
      });
      const { token, id } = await this.createToken(
        tx,
        customer.id,
        'PASSWORD_RESET',
        PASSWORD_RESET_MINUTES * 60_000,
      );
      return queueEmail(tx, {
        kind: 'password_reset',
        dedupeKey: `password_reset:${id}`,
        to: customer.email,
        sensitive: true,
        rendered: passwordResetEmail(
          // In the fragment: never sent to a server, so never in an access log.
          `${storefrontUrl()}/account/reset-password#token=${token}`,
          PASSWORD_RESET_MINUTES,
        ),
      });
    });
    this.events.emit('customer.password_reset_requested', { customerId: customer.id });
    if (emailId) await this.email.enqueueSend();
  }

  /**
   * Sets a new password from a reset link: the token is single-use and
   * expires; every session of the account is revoked afterwards (whoever
   * held the old password is signed out).
   */
  async confirmPasswordReset(token: string, newPassword: string, ctx: RequestContext = {}) {
    const passwordHash = await hashPassword(newPassword);
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await this.consumeToken(tx, token, 'PASSWORD_RESET');
      const updated = await tx.customer.update({
        where: { id: row.customerId },
        data: { passwordHash },
      });
      await tx.customerToken.updateMany({
        where: { customerId: row.customerId, purpose: 'PASSWORD_RESET', usedAt: null },
        data: { usedAt: new Date() },
      });
      await this.audit.record(
        {
          actor: this.actorFor(updated, ctx),
          action: 'customer.password_reset',
          subjectType: 'customer',
          subjectId: updated.id,
        },
        tx,
      );
      return updated;
    });
    await this.sessions.destroyAllForUser('customer', customer.id);
    this.events.emit('customer.password_reset', { customerId: customer.id });
  }

  async verifyEmail(token: string, ctx: RequestContext = {}): Promise<void> {
    const customer = await this.prisma.$transaction(async (tx) => {
      const row = await this.consumeToken(tx, token, 'EMAIL_VERIFICATION');
      const updated = await tx.customer.update({
        where: { id: row.customerId },
        data: { emailVerifiedAt: new Date() },
      });
      await this.audit.record(
        {
          actor: this.actorFor(updated, ctx),
          action: 'customer.email_verified',
          subjectType: 'customer',
          subjectId: updated.id,
        },
        tx,
      );
      return updated;
    });
    this.events.emit('customer.email_verified', { customerId: customer.id });
  }

  /** A fresh verification link for a signed-in customer who hasn't confirmed yet. */
  async resendVerification(actor: CustomerActor): Promise<{ alreadyVerified: boolean }> {
    const customer = await this.prisma.customer.findUnique({ where: { id: actor.id } });
    if (!customer || customer.deletedAt !== null) throw new UnauthorizedException();
    if (customer.emailVerifiedAt) return { alreadyVerified: true };
    const emailId = await this.prisma.$transaction((tx) => this.issueVerification(tx, customer));
    this.events.emit('customer.verification_requested', { customerId: customer.id });
    if (emailId) await this.email.enqueueSend();
    return { alreadyVerified: false };
  }

  private async issueVerification(
    tx: Prisma.TransactionClient,
    customer: { id: string; email: string },
  ): Promise<string | null> {
    await tx.customerToken.updateMany({
      where: { customerId: customer.id, purpose: 'EMAIL_VERIFICATION', usedAt: null },
      data: { usedAt: new Date() },
    });
    const { token, id } = await this.createToken(
      tx,
      customer.id,
      'EMAIL_VERIFICATION',
      EMAIL_VERIFICATION_HOURS * 3_600_000,
    );
    return queueEmail(tx, {
      kind: 'email_verification',
      dedupeKey: `email_verification:${id}`,
      to: customer.email,
      sensitive: true,
      rendered: emailVerificationEmail(
        `${storefrontUrl()}/account/verify-email#token=${token}`,
        EMAIL_VERIFICATION_HOURS,
      ),
    });
  }

  /** 32 random bytes; only the SHA-256 is stored, as with sessions. */
  private async createToken(
    tx: Prisma.TransactionClient,
    customerId: string,
    purpose: 'PASSWORD_RESET' | 'EMAIL_VERIFICATION',
    ttlMs: number,
  ): Promise<{ token: string; id: string }> {
    const token = randomBytes(32).toString('base64url');
    const row = await tx.customerToken.create({
      data: {
        customerId,
        purpose,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + ttlMs),
      },
      select: { id: true },
    });
    return { token, id: row.id };
  }

  /**
   * Marks a token used and returns it — exactly once: the conditional update
   * means two simultaneous uses of one link can't both succeed. Unknown,
   * used, expired, wrong-purpose and deleted-account tokens look the same.
   */
  private async consumeToken(
    tx: Prisma.TransactionClient,
    token: string,
    purpose: 'PASSWORD_RESET' | 'EMAIL_VERIFICATION',
  ) {
    const row = await tx.customerToken.findUnique({
      where: { tokenHash: hashToken(token) },
      select: {
        id: true,
        customerId: true,
        purpose: true,
        customer: { select: { deletedAt: true } },
      },
    });
    if (!row || row.purpose !== purpose || row.customer.deletedAt !== null) throw invalidToken();
    const used = await tx.customerToken.updateMany({
      where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (used.count !== 1) throw invalidToken();
    return row;
  }

  actorFor(customer: { id: string; email: string }, ctx: RequestContext = {}): CustomerActor {
    return {
      type: 'CUSTOMER',
      id: customer.id,
      email: customer.email,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    };
  }
}

export function toPublicCustomer(customer: {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
}): PublicCustomer {
  return {
    id: customer.id,
    email: customer.email,
    firstName: customer.firstName,
    lastName: customer.lastName,
  };
}

const DUMMY_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHR2YWx1ZQ$KqNlMBfmDU3xNPMYYSJPJPWiKMFmBHqZUmVCCG2lVvQ';
