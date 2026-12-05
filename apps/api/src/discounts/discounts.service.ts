import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type CreateDiscountCodeInput,
  type DiscountRule,
  type ListDiscountCodesQuery,
  type UpdateDiscountCodeInput,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

type Client = Prisma.TransactionClient | PrismaService;

const codeSelect = {
  id: true,
  code: true,
  description: true,
  kind: true,
  value: true,
  currency: true,
  minSubtotalMinor: true,
  usageLimit: true,
  startsAt: true,
  endsAt: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DiscountCodeSelect;
export type DiscountCodeRow = Prisma.DiscountCodeGetPayload<{ select: typeof codeSelect }>;

/** Uses that count against a limit: redemptions of orders that were not cancelled. */
const activeRedemptions = { where: { order: { status: { not: 'CANCELLED' as const } } } };

export function toRule(row: DiscountCodeRow): DiscountRule {
  return {
    code: row.code,
    kind: row.kind,
    value: row.value,
    currency: row.currency,
    minSubtotalMinor: row.minSubtotalMinor,
    usageLimit: row.usageLimit,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    isActive: row.isActive,
  };
}

/**
 * Discount codes (M7, ADR 0002: basic codes only). Admin CRUD here
 * (discount:read / discount:write, audited in the write's transaction);
 * checkout reads codes through the helpers at the bottom and applies the
 * pure rules in packages/shared/src/checkout/discounts.ts.
 *
 * A code is never deleted (orders keep its text as a snapshot, and its
 * redemptions keep the history): deactivate it.
 */
@Injectable()
export class DiscountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly events: DomainEventsService,
    private readonly audit: AuditService,
  ) {}

  async list(actor: Actor, query: ListDiscountCodesQuery) {
    this.authz.require(actor, 'discount:read');
    const where: Prisma.DiscountCodeWhereInput =
      query.active === undefined ? {} : { isActive: query.active === 'true' };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.discountCode.count({ where }),
      this.prisma.discountCode.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        select: { ...codeSelect, _count: { select: { redemptions: activeRedemptions } } },
      }),
    ]);
    return {
      items: rows.map(({ _count, ...row }) => ({ ...row, usedCount: _count.redemptions })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }

  async get(actor: Actor, id: string) {
    this.authz.require(actor, 'discount:read');
    const row = await this.prisma.discountCode.findUnique({
      where: { id },
      select: { ...codeSelect, _count: { select: { redemptions: activeRedemptions } } },
    });
    if (!row) throw new NotFoundException('Discount code not found');
    const { _count, ...rest } = row;
    return { ...rest, usedCount: _count.redemptions };
  }

  async create(actor: Actor, input: CreateDiscountCodeInput) {
    this.authz.require(actor, 'discount:write');
    let created: DiscountCodeRow;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.discountCode.create({ data: input, select: codeSelect });
        await this.audit.record(
          {
            actor,
            action: 'discount_code.created',
            subjectType: 'discount_code',
            subjectId: row.id,
            after: snapshot(row),
          },
          tx,
        );
        return row;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          code: 'DISCOUNT_CODE_TAKEN',
          message: 'A discount code with this text already exists',
        });
      }
      throw err;
    }
    this.events.emit('discount_code.created', { discountCodeId: created.id, code: created.code });
    return this.get(actor, created.id);
  }

  async update(actor: Actor, id: string, input: UpdateDiscountCodeInput) {
    this.authz.require(actor, 'discount:write');
    const result = await this.prisma.$transaction(async (tx) => {
      const before = await tx.discountCode.findUnique({ where: { id }, select: codeSelect });
      if (!before) throw new NotFoundException('Discount code not found');
      const merged = { ...before, ...input };
      if (merged.kind === 'PERCENTAGE' && merged.value > 10_000) {
        throw new UnprocessableEntityException('A percentage is at most 10000 basis points (100%)');
      }
      if (merged.startsAt && merged.endsAt && merged.startsAt >= merged.endsAt) {
        throw new UnprocessableEntityException('startsAt must be before endsAt');
      }
      const after = await tx.discountCode.update({
        where: { id },
        data: input,
        select: codeSelect,
      });
      await this.audit.record(
        {
          actor,
          action: 'discount_code.updated',
          subjectType: 'discount_code',
          subjectId: id,
          before: snapshot(before),
          after: snapshot(after),
        },
        tx,
      );
      return after;
    });
    this.events.emit('discount_code.updated', {
      discountCodeId: id,
      code: result.code,
      changed: Object.keys(input),
    });
    return this.get(actor, id);
  }

  // -------------------------------------------------------------------------
  // Checkout helpers (no permission: the shopper's code is checked by rules)
  // -------------------------------------------------------------------------

  findByCode(client: Client, code: string): Promise<DiscountCodeRow | null> {
    return client.discountCode.findUnique({ where: { code }, select: codeSelect });
  }

  findById(client: Client, id: string): Promise<DiscountCodeRow | null> {
    return client.discountCode.findUnique({ where: { id }, select: codeSelect });
  }

  usedCount(client: Client, discountCodeId: string): Promise<number> {
    return client.discountRedemption.count({
      where: { discountCodeId, ...activeRedemptions.where },
    });
  }

  /**
   * Locks the code row for a redemption (placing an order). Redemptions of
   * one code serialize here, so a usage limit can't be overrun by two
   * checkouts placing at once.
   */
  async lock(tx: Prisma.TransactionClient, id: string): Promise<DiscountCodeRow | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM discount_codes WHERE id = ${id} FOR UPDATE`;
    if (!rows[0]) return null;
    return this.findById(tx, id);
  }
}

function snapshot(row: DiscountCodeRow): Record<string, unknown> {
  return {
    code: row.code,
    description: row.description,
    kind: row.kind,
    value: row.value,
    minSubtotalMinor: row.minSubtotalMinor,
    usageLimit: row.usageLimit,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    isActive: row.isActive,
  };
}
