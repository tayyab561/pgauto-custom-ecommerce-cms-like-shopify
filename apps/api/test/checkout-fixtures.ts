import type { CustomerActor } from '@pgautohub/shared';
import type { PrismaService } from '../src/common/prisma.service';
import type { AvailabilityService } from '../src/inventory/availability.service';
import type { SessionService } from '../src/auth/session.service';
import type { Shopper } from '../src/checkout/shopper';
import { RUN_TOKEN, uniqueEmail } from './harness';

/**
 * Sellable variants for cart/checkout tests (M5): an ACTIVE product with a
 * quantity rule, one variant, stock at fresh warehouses (with the OPENING
 * ledger row the seed would write) and a refreshed availability snapshot —
 * the only place the cart may read price and stock from.
 */

let counter = 0;

export interface Sellable {
  variantId: string;
  productId: string;
  sku: string;
  inventoryItemId: string;
  locations: Array<{ id: string; code: string; levelId: string }>;
}

export async function createSellable(
  prisma: PrismaService,
  availability: AvailabilityService,
  options: {
    /** On-hand per warehouse; one warehouse per entry. */
    stock: number[];
    priceMinor?: number;
    minQuantity?: number;
    quantityStep?: number;
    weightGrams?: number | null;
    tracked?: boolean;
    refresh?: boolean;
  },
): Promise<Sellable> {
  counter += 1;
  const token = `${RUN_TOKEN}-c${counter}`;
  const product = await prisma.product.create({
    data: {
      title: `Checkout Wheel ${token}`,
      slug: `checkout-wheel-${token}`,
      status: 'ACTIVE',
      publishedAt: new Date(),
      minOrderQuantity: options.minQuantity ?? 1,
      orderQuantityStep: options.quantityStep ?? 1,
    },
  });
  const variant = await prisma.variant.create({
    data: {
      productId: product.id,
      sku: `CO-${token}`,
      priceMinor: options.priceMinor ?? 25_000,
      weightGrams: options.weightGrams === undefined ? 12_000 : options.weightGrams,
      inventoryItem: { create: { tracked: options.tracked ?? true } },
    },
    include: { inventoryItem: true },
  });
  const inventoryItemId = variant.inventoryItem!.id;

  const locations: Sellable['locations'] = [];
  for (const [i, onHand] of options.stock.entries()) {
    const location = await prisma.location.create({
      data: { code: `CO-${token}-${i}`, name: `Checkout warehouse ${token} ${i}` },
    });
    const level = await prisma.inventoryLevel.create({
      data: { inventoryItemId, locationId: location.id, onHand },
    });
    await prisma.inventoryLedgerEntry.create({
      data: {
        inventoryItemId,
        variantId: variant.id,
        sku: variant.sku,
        locationId: location.id,
        locationCode: location.code,
        delta: onHand,
        onHandAfter: onHand,
        reason: 'OPENING',
        actorType: 'SYSTEM',
        actorEmail: 'system:test-fixture',
      },
    });
    locations.push({ id: location.id, code: location.code, levelId: level.id });
  }

  if (options.refresh ?? true) await availability.refresh({ variantIds: [variant.id] });
  return {
    variantId: variant.id,
    productId: product.id,
    sku: variant.sku,
    inventoryItemId,
    locations,
  };
}

export const guest = (cartToken: string | null = null): Shopper => ({ customer: null, cartToken });

export async function createCustomer(
  prisma: PrismaService,
  sessions?: SessionService,
): Promise<{ actor: CustomerActor; shopper: Shopper; cookie: string | null }> {
  const email = uniqueEmail('shopper');
  const row = await prisma.customer.create({ data: { email } });
  const actor: CustomerActor = { type: 'CUSTOMER', id: row.id, email };
  const cookie = sessions ? `pgah_customer=${await sessions.create('customer', row.id)}` : null;
  return { actor, shopper: { customer: actor, cartToken: null }, cookie };
}

export const ADDRESS = {
  firstName: 'Pat',
  lastName: 'Driver',
  line1: '100 Main St',
  city: 'Orlando',
  region: 'FL',
  postalCode: '32801',
  countryCode: 'US',
} as const;

/** Level row → reserved, and Σ ACTIVE reservation quantities, which must be equal. */
export async function reservedState(prisma: PrismaService, levelId: string) {
  const [level, sum] = await Promise.all([
    prisma.inventoryLevel.findUniqueOrThrow({ where: { id: levelId } }),
    prisma.inventoryReservation.aggregate({
      where: { inventoryLevelId: levelId, status: 'ACTIVE' },
      _sum: { quantity: true },
    }),
  ]);
  return { onHand: level.onHand, reserved: level.reserved, activeSum: sum._sum.quantity ?? 0 };
}

/** A shipping rate that exists only for one test file run, cheapest of all so tests pick it deterministically. */
export async function ensureTestRate(prisma: PrismaService) {
  return prisma.shippingRate.create({
    data: {
      name: `Test flat ${RUN_TOKEN}-${(counter += 1)}`,
      kind: 'FLAT',
      amountMinor: 1500,
      position: 0,
    },
  });
}
