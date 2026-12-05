import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import type { Actor, ShippingRateInput, ShippingRateRule } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

type Tx = Prisma.TransactionClient;

/**
 * Rule-based shipping rates (ADR 0002: dropship, so shipping is a pricing
 * rule, not a carrier quote). Admins manage the rows; checkout evaluates the
 * active ones with the pure `shippingOptions` in packages/shared.
 *
 * Evaluated per checkout request, not materialized: the answer depends on
 * that cart's subtotal and weight, so there is nothing to precompute, and
 * the input is a handful of rows read in one indexed query. CLAUDE.md's
 * "no live rule evaluation in hot paths" is about catalog-wide rules
 * (collections, feeds) on browse paths — this is neither.
 */
@Injectable()
export class ShippingRatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  /** Active rates as rules, in admin order. One query. */
  async activeRules(tx: Tx | PrismaService = this.prisma): Promise<ShippingRateRule[]> {
    const rows = await tx.shippingRate.findMany({
      where: { isActive: true },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      amountMinor: row.amountMinor,
      currency: row.currency,
      minSubtotalMinor: row.minSubtotalMinor,
      maxSubtotalMinor: row.maxSubtotalMinor,
      minWeightGrams: row.minWeightGrams,
      maxWeightGrams: row.maxWeightGrams,
      freeOverMinor: row.freeOverMinor,
    }));
  }

  async list(actor: Actor) {
    this.authz.require(actor, 'settings:read');
    return {
      items: await this.prisma.shippingRate.findMany({
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      }),
    };
  }

  async create(actor: Actor, input: ShippingRateInput) {
    this.authz.require(actor, 'settings:write');
    const rate = await this.prisma.$transaction(async (tx) => {
      const created = await tx.shippingRate.create({ data: toData(input) });
      await this.audit.record(
        {
          actor,
          action: 'shipping_rate.created',
          subjectType: 'shipping_rate',
          subjectId: created.id,
          after: toData(input),
        },
        tx,
      );
      return created;
    });
    this.events.emit('shipping_rate.created', { shippingRateId: rate.id, name: rate.name });
    return rate;
  }

  async replace(actor: Actor, id: string, input: ShippingRateInput) {
    this.authz.require(actor, 'settings:write');
    const rate = await this.prisma.$transaction(async (tx) => {
      const before = await tx.shippingRate.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Shipping rate not found');
      const updated = await tx.shippingRate.update({ where: { id }, data: toData(input) });
      await this.audit.record(
        {
          actor,
          action: 'shipping_rate.updated',
          subjectType: 'shipping_rate',
          subjectId: id,
          before: snapshot(before),
          after: snapshot(updated),
        },
        tx,
      );
      return updated;
    });
    this.events.emit('shipping_rate.updated', { shippingRateId: rate.id, name: rate.name });
    return rate;
  }

  /** Open checkouts that had chosen it fall back to "choose a rate" (FK SET NULL). */
  async remove(actor: Actor, id: string): Promise<void> {
    this.authz.require(actor, 'settings:write');
    const rate = await this.prisma.$transaction(async (tx) => {
      const before = await tx.shippingRate.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Shipping rate not found');
      await tx.shippingRate.delete({ where: { id } });
      await this.audit.record(
        {
          actor,
          action: 'shipping_rate.deleted',
          subjectType: 'shipping_rate',
          subjectId: id,
          before: snapshot(before),
        },
        tx,
      );
      return before;
    });
    this.events.emit('shipping_rate.deleted', { shippingRateId: rate.id, name: rate.name });
  }
}

function toData(input: ShippingRateInput) {
  return {
    name: input.name,
    kind: input.kind,
    amountMinor: input.amountMinor,
    currency: input.currency,
    freeOverMinor: input.freeOverMinor,
    isActive: input.isActive,
    position: input.position,
    minSubtotalMinor: input.kind === 'PRICE' ? input.minSubtotalMinor : null,
    maxSubtotalMinor: input.kind === 'PRICE' ? input.maxSubtotalMinor : null,
    minWeightGrams: input.kind === 'WEIGHT' ? input.minWeightGrams : null,
    maxWeightGrams: input.kind === 'WEIGHT' ? input.maxWeightGrams : null,
  };
}

/** The row as recorded in the audit trail: everything but the timestamps. */
function snapshot(row: Prisma.ShippingRateGetPayload<object>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...row };
  delete copy.createdAt;
  delete copy.updatedAt;
  return copy;
}
