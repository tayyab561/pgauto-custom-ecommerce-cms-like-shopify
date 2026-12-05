import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Actor, UpdateVariantInput, UpdateVariantPriceInput } from '@pgautohub/shared';
import { marginMinor, marginPercent } from '@pgautohub/shared';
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

    const after = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.variant.update({
        where: { id: variantId },
        data: { priceMinor: input.priceMinor },
      });
      await this.audit.record(
        {
          actor,
          action: 'variant.price_changed',
          subjectType: 'variant',
          subjectId: variantId,
          before: { priceMinor: before.priceMinor, currency: before.currency },
          after: { priceMinor: updated.priceMinor, currency: updated.currency },
        },
        tx,
      );
      return updated;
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
    return {
      ...variant,
      marginMinor: marginMinor(variant.priceMinor, variant.costMinor),
      marginPercent: marginPercent(variant.priceMinor, variant.costMinor),
    };
  }

  /** Full variant edit. Price-only changes should use updateVariantPrice. */
  async updateVariant(actor: Actor, variantId: string, input: UpdateVariantInput) {
    this.authz.require(actor, 'product:write');

    const before = await this.prisma.variant.findUnique({ where: { id: variantId } });
    if (!before) throw new NotFoundException('Variant not found');

    if (input.sku && input.sku !== before.sku) {
      const clash = await this.prisma.variant.findUnique({ where: { sku: input.sku } });
      if (clash) throw new BadRequestException(`SKU ${input.sku} is already in use`);
    }

    const tracked = [
      'sku',
      'barcode',
      'gtin',
      'mpn',
      'priceMinor',
      'compareAtMinor',
      'costMinor',
      'weightGrams',
      'lengthMm',
      'widthMm',
      'heightMm',
    ] as const;

    const { after, changed } = await this.prisma.$transaction(async (tx) => {
      const after = await tx.variant.update({
        where: { id: variantId },
        data: {
          ...(input.sku !== undefined ? { sku: input.sku } : {}),
          ...(input.barcode !== undefined ? { barcode: input.barcode ?? null } : {}),
          ...(input.gtin !== undefined ? { gtin: input.gtin ?? null } : {}),
          ...(input.mpn !== undefined ? { mpn: input.mpn ?? null } : {}),
          ...(input.priceMinor !== undefined ? { priceMinor: input.priceMinor } : {}),
          ...(input.compareAtMinor !== undefined
            ? { compareAtMinor: input.compareAtMinor ?? null }
            : {}),
          ...(input.costMinor !== undefined ? { costMinor: input.costMinor ?? null } : {}),
          ...(input.weightGrams !== undefined ? { weightGrams: input.weightGrams ?? null } : {}),
          ...(input.lengthMm !== undefined ? { lengthMm: input.lengthMm ?? null } : {}),
          ...(input.widthMm !== undefined ? { widthMm: input.widthMm ?? null } : {}),
          ...(input.heightMm !== undefined ? { heightMm: input.heightMm ?? null } : {}),
        },
      });

      const changed = tracked.filter((key) => before[key] !== after[key]);
      await this.audit.record(
        {
          actor,
          action: 'variant.updated',
          subjectType: 'variant',
          subjectId: variantId,
          before: Object.fromEntries(changed.map((key) => [key, before[key]])),
          after: Object.fromEntries(changed.map((key) => [key, after[key]])),
        },
        tx,
      );
      return { after, changed };
    });

    this.events.emit('variant.updated', { variantId, sku: after.sku, changed: [...changed] });

    if (changed.includes('priceMinor')) {
      this.events.emit('variant.price_changed', {
        variantId,
        sku: after.sku,
        beforeMinor: before.priceMinor,
        afterMinor: after.priceMinor,
        currency: after.currency,
      });
    }

    return {
      ...after,
      marginMinor: marginMinor(after.priceMinor, after.costMinor),
      marginPercent: marginPercent(after.priceMinor, after.costMinor),
    };
  }
}
