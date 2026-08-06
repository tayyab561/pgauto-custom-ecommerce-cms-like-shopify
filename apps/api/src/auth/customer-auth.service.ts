import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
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

    const customer = await this.prisma.customer.create({
      data: {
        email: input.email,
        passwordHash: await hashPassword(input.password),
        firstName: input.firstName ?? null,
        lastName: input.lastName ?? null,
      },
    });

    const sessionToken = await this.sessions.create('customer', customer.id);
    const actor = this.actorFor(customer, ctx);

    await this.audit.record({
      actor,
      action: 'customer.registered',
      subjectType: 'customer',
      subjectId: customer.id,
    });
    this.events.emit('customer.registered', { customerId: customer.id, email: customer.email });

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
