import { Injectable } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type AvailabilityStatus,
  type ListAvailabilityQuery,
  deriveAvailability,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';

/** What every consumer gets for a variant: one row, read as-is. */
export interface AvailabilitySnapshot {
  variantId: string;
  status: AvailabilityStatus;
  availableQuantity: number;
  locations: Array<{ code: string; available: number }>;
  priceMinor: number;
  compareAtMinor: number | null;
  currency: string;
  /** The product's quantity rule (M5): the cart enforces it, the page shows it. */
  minQuantity: number;
  quantityStep: number;
  refreshedAt: Date;
}

/** Variants are rebuilt in pages of this size so a full refresh never loads the catalog at once. */
const REFRESH_PAGE = 500;

/**
 * The single source of truth for "can this variant be bought, and for how
 * much" (architecture.md, the one-truth rule).
 *
 * - `refresh` is the ONLY writer of `variant_availability`. It runs in the
 *   worker (`inventory.refresh-availability` job), queued after stock, price
 *   and status changes and every 15 minutes in full as a safety net. The
 *   rule itself is `deriveAvailability` in packages/shared.
 * - `forVariants` is what the storefront page, the GMC feed (M9) and cart
 *   validation (M5) call. It reads the stored row and computes nothing, so
 *   a request never evaluates stock live and two consumers can never
 *   disagree: they are handed the same row.
 *
 * A variant with no row yet (created since the last refresh) is reported
 * UNAVAILABLE: no offer on the page, no item in the feed, never a $0 price.
 * Failing closed is what keeps an unchecked item out of Merchant Center.
 */
@Injectable()
export class AvailabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly events: DomainEventsService,
  ) {}

  /**
   * Recomputes and stores availability. No ids = every variant. Writes only
   * rows whose content changed, and emits `availability.changed` for them.
   */
  async refresh(scope: { variantIds?: string[]; productIds?: string[] } = {}) {
    const full = !scope.variantIds?.length && !scope.productIds?.length;
    const filter: Prisma.VariantWhereInput = full
      ? {}
      : {
          OR: [
            ...(scope.variantIds?.length ? [{ id: { in: scope.variantIds } }] : []),
            ...(scope.productIds?.length ? [{ productId: { in: scope.productIds } }] : []),
          ],
        };

    let cursor: string | undefined;
    let refreshed = 0;
    const changed: string[] = [];

    for (;;) {
      const variants = await this.prisma.variant.findMany({
        where: filter,
        orderBy: { id: 'asc' },
        take: REFRESH_PAGE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        select: {
          id: true,
          priceMinor: true,
          compareAtMinor: true,
          currency: true,
          product: {
            select: { status: true, minOrderQuantity: true, orderQuantityStep: true },
          },
          inventoryItem: {
            select: {
              tracked: true,
              levels: {
                select: {
                  onHand: true,
                  reserved: true,
                  location: { select: { code: true, isActive: true } },
                },
              },
            },
          },
          availability: true,
        },
      });
      if (variants.length === 0) break;
      cursor = variants[variants.length - 1]!.id;
      refreshed += variants.length;

      const writes: Prisma.PrismaPromise<unknown>[] = [];
      const now = new Date();
      for (const variant of variants) {
        const derived = deriveAvailability({
          productStatus: variant.product.status,
          tracked: variant.inventoryItem ? variant.inventoryItem.tracked : null,
          levels: (variant.inventoryItem?.levels ?? []).map((level) => ({
            locationCode: level.location.code,
            locationActive: level.location.isActive,
            onHand: level.onHand,
            reserved: level.reserved,
          })),
          minQuantity: variant.product.minOrderQuantity,
        });
        const next = {
          status: derived.status,
          availableQuantity: derived.availableQuantity,
          locations: derived.locations,
          priceMinor: variant.priceMinor,
          compareAtMinor: variant.compareAtMinor,
          currency: variant.currency,
          minQuantity: variant.product.minOrderQuantity,
          quantityStep: variant.product.orderQuantityStep,
        };
        const current = variant.availability;
        if (
          current &&
          current.status === next.status &&
          current.availableQuantity === next.availableQuantity &&
          JSON.stringify(current.locations) === JSON.stringify(next.locations) &&
          current.priceMinor === next.priceMinor &&
          current.compareAtMinor === next.compareAtMinor &&
          current.currency === next.currency &&
          current.minQuantity === next.minQuantity &&
          current.quantityStep === next.quantityStep
        ) {
          continue;
        }
        changed.push(variant.id);
        writes.push(
          this.prisma.variantAvailability.upsert({
            where: { variantId: variant.id },
            create: { variantId: variant.id, ...next, refreshedAt: now },
            update: { ...next, refreshedAt: now },
          }),
        );
      }
      if (writes.length > 0) await this.prisma.$transaction(writes);
      if (variants.length < REFRESH_PAGE) break;
    }

    for (let i = 0; i < changed.length; i += 1000) {
      this.events.emit('availability.changed', { variantIds: changed.slice(i, i + 1000) });
    }
    return { refreshed, changed: changed.length };
  }

  /**
   * The hot-path read: one query, no computation. Every requested id gets an
   * answer; one with no stored row yet is UNAVAILABLE.
   */
  async forVariants(
    variantIds: string[],
    /** Pass the caller's transaction client when calling inside one (M5 checkout). */
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, AvailabilitySnapshot>> {
    const rows = await client.variantAvailability.findMany({
      where: { variantId: { in: variantIds } },
    });
    const byId = new Map(rows.map((row) => [row.variantId, row]));
    const result = new Map<string, AvailabilitySnapshot>();
    for (const variantId of variantIds) {
      const row = byId.get(variantId);
      result.set(
        variantId,
        row
          ? {
              variantId,
              status: row.status,
              availableQuantity: row.availableQuantity,
              locations: row.locations as AvailabilitySnapshot['locations'],
              priceMinor: row.priceMinor,
              compareAtMinor: row.compareAtMinor,
              currency: row.currency,
              minQuantity: row.minQuantity,
              quantityStep: row.quantityStep,
              refreshedAt: row.refreshedAt,
            }
          : {
              variantId,
              status: 'UNAVAILABLE',
              availableQuantity: 0,
              locations: [],
              priceMinor: 0,
              compareAtMinor: null,
              currency: 'USD',
              minQuantity: 1,
              quantityStep: 1,
              refreshedAt: new Date(0),
            },
      );
    }
    return result;
  }

  /** Admin view of the stored snapshots. */
  async list(actor: Actor, query: ListAvailabilityQuery) {
    this.authz.require(actor, 'inventory:read');
    const where: Prisma.VariantAvailabilityWhereInput = query.status
      ? { status: query.status }
      : {};
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.variantAvailability.count({ where }),
      this.prisma.variantAvailability.findMany({
        where,
        orderBy: [{ refreshedAt: 'desc' }, { variantId: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: { variant: { select: { sku: true } } },
      }),
    ]);
    return {
      items: rows.map(({ variant, ...row }) => ({ ...row, sku: variant.sku })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }
}
