import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import type {
  Actor,
  AdjustInventoryInput,
  ListLedgerQuery,
  ListLevelsQuery,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { changeLevel, lockOrCreateLevel } from './inventory-ledger';

/**
 * Manual stock changes and inventory reads.
 *
 * A write is: permission → one transaction (lock the level, change it, append
 * the ledger row, write the audit entry) → domain event after commit. Supplier
 * sync changes stock through the same ledger helper (supplier-sync.service.ts).
 */
@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  async adjust(actor: Actor, input: AdjustInventoryInput) {
    this.authz.require(actor, 'inventory:write');

    const result = await this.prisma.$transaction(async (tx) => {
      const variant = await tx.variant.findUnique({
        where: { id: input.variantId },
        select: { id: true, sku: true, inventoryItem: { select: { id: true } } },
      });
      if (!variant) throw new NotFoundException('Variant not found');
      const location = await tx.location.findUnique({ where: { id: input.locationId } });
      if (!location) throw new NotFoundException('Location not found');
      if (!location.isActive)
        throw new BadRequestException(`Location ${location.code} is inactive`);

      const inventoryItemId =
        variant.inventoryItem?.id ??
        (await tx.inventoryItem.create({ data: { variantId: variant.id } })).id;
      const level = await lockOrCreateLevel(tx, inventoryItemId, location.id);

      const toOnHand = input.mode === 'set' ? input.quantity : level.onHand + input.quantity;
      if (toOnHand < 0) {
        throw new BadRequestException(
          `Would leave ${variant.sku} at ${location.code} with ${toOnHand} on hand (has ${level.onHand})`,
        );
      }
      if (toOnHand === level.onHand) {
        throw new BadRequestException(`${variant.sku} at ${location.code} already has ${toOnHand}`);
      }

      const entry = await changeLevel(tx, {
        level,
        inventoryItemId,
        variantId: variant.id,
        sku: variant.sku,
        locationId: location.id,
        locationCode: location.code,
        toOnHand,
        reason: 'ADJUSTMENT',
        note: input.note,
        actor,
      });
      await this.audit.record(
        {
          actor,
          action: 'inventory.adjusted',
          subjectType: 'inventory_level',
          subjectId: level.id,
          before: { onHand: level.onHand },
          after: {
            onHand: toOnHand,
            sku: variant.sku,
            locationCode: location.code,
            note: input.note,
            ledgerEntryId: entry.id,
          },
        },
        tx,
      );
      return { entry, fromOnHand: level.onHand, levelId: level.id };
    });

    this.events.emit('inventory.changed', {
      variantId: result.entry.variantId,
      sku: result.entry.sku,
      locationCode: result.entry.locationCode,
      beforeOnHand: result.fromOnHand,
      afterOnHand: result.entry.onHandAfter,
      reason: 'adjustment',
      ledgerEntryId: result.entry.id,
    });

    return { levelId: result.levelId, onHand: result.entry.onHandAfter, ledgerEntry: result.entry };
  }

  /** Active locations (a handful), with the supplier that owns a dropship one. One query. */
  async listLocations(actor: Actor) {
    this.authz.require(actor, 'inventory:read');
    const locations = await this.prisma.location.findMany({
      where: { isActive: true },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true, supplier: { select: { id: true, name: true } } },
    });
    return { items: locations };
  }

  /** Per-location levels with their variant and location; a fixed number of queries. */
  async listLevels(actor: Actor, query: ListLevelsQuery) {
    this.authz.require(actor, 'inventory:read');
    const where: Prisma.InventoryLevelWhereInput = {
      ...(query.locationId ? { locationId: query.locationId } : {}),
      ...(query.sku
        ? { inventoryItem: { variant: { sku: { contains: query.sku, mode: 'insensitive' } } } }
        : {}),
      ...(query.productId ? { inventoryItem: { variant: { productId: query.productId } } } : {}),
    };
    const [total, levels] = await this.prisma.$transaction([
      this.prisma.inventoryLevel.count({ where }),
      this.prisma.inventoryLevel.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: {
          location: { select: { id: true, code: true, supplierId: true } },
          inventoryItem: {
            select: {
              tracked: true,
              variant: {
                select: { id: true, sku: true, product: { select: { id: true, title: true } } },
              },
            },
          },
        },
      }),
    ]);
    return {
      items: levels.map((level) => ({
        id: level.id,
        variantId: level.inventoryItem.variant.id,
        sku: level.inventoryItem.variant.sku,
        productTitle: level.inventoryItem.variant.product.title,
        tracked: level.inventoryItem.tracked,
        location: level.location,
        onHand: level.onHand,
        reserved: level.reserved,
        available: Math.max(0, level.onHand - level.reserved),
        updatedAt: level.updatedAt,
      })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }

  /** Ledger rows, newest first. Values only (no joins), so always two queries. */
  async listLedger(actor: Actor, query: ListLedgerQuery) {
    this.authz.require(actor, 'inventory:read');
    const where: Prisma.InventoryLedgerEntryWhereInput = {
      ...(query.variantId ? { variantId: query.variantId } : {}),
      ...(query.locationId ? { locationId: query.locationId } : {}),
      ...(query.syncRunId ? { syncRunId: query.syncRunId } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.inventoryLedgerEntry.count({ where }),
      this.prisma.inventoryLedgerEntry.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
      }),
    ]);
    return { items, total, page: query.page, perPage: query.perPage };
  }
}
