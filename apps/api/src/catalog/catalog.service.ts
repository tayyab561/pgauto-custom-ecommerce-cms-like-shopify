import { Injectable, NotFoundException } from '@nestjs/common';
import type { Actor, UpdateVariantPriceInput } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

/**
 * A thin slice of catalog writes, built in M2 to exercise the full write path:
 * permission check -> mutation -> audit entry -> domain event. The rest of the
 * catalog module arrives in M3 and follows this shape.
 */
@Injectable()
export class CatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  async updateVariantPrice(actor: Actor, variantId: string, input: UpdateVariantPriceInput) {
    this.authz.require(actor, 'product:write');

    const before = await this.prisma.variant.findUnique({ where: { id: variantId } });
    if (!before) throw new NotFoundException('Variant not found');

    const after = await this.prisma.variant.update({
      where: { id: variantId },
      data: { priceMinor: input.priceMinor },
    });

    await this.audit.record({
      actor,
      action: 'variant.price_changed',
      subjectType: 'variant',
      subjectId: variantId,
      before: { priceMinor: before.priceMinor, currency: before.currency },
      after: { priceMinor: after.priceMinor, currency: after.currency },
    });

    this.events.emit('variant.price_changed', {
      variantId,
      sku: after.sku,
      beforeMinor: before.priceMinor,
      afterMinor: after.priceMinor,
      currency: after.currency,
    });

    return after;
  }

  async getVariant(actor: Actor, variantId: string) {
    this.authz.require(actor, 'product:read');
    const variant = await this.prisma.variant.findUnique({ where: { id: variantId } });
    if (!variant) throw new NotFoundException('Variant not found');
    return variant;
  }
}
