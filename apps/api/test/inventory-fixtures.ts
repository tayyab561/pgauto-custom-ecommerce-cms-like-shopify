import type { SupplierProfileConfig } from '@pgautohub/shared';
import type { PrismaService } from '../src/common/prisma.service';
import { RUN_TOKEN } from './harness';

/**
 * A supplier that exists only for one test: its own warehouse, mapping
 * profile, variants with stock there (and an OPENING ledger row for each, as
 * the seed writes, so on_hand stays derivable from the ledger) and,
 * optionally, existing supplier_products links. Everything is suffixed with
 * RUN_TOKEN because the test database persists between runs.
 */

let counter = 0;

export interface SupplierFixture {
  token: string;
  supplier: { id: string; code: string };
  location: { id: string; code: string };
  variants: Array<{ id: string; sku: string; mpn: string; inventoryItemId: string }>;
  /** Supplier SKU for variant i (when linked). */
  supplierSku: (i: number) => string;
}

export async function createSupplierFixture(
  prisma: PrismaService,
  options: {
    stock: number[];
    link?: boolean;
    costMinor?: number;
    profile?: Partial<SupplierProfileConfig>;
  },
): Promise<SupplierFixture> {
  counter += 1;
  const token = `${RUN_TOKEN}-${counter}`;
  const supplier = await prisma.supplier.create({
    data: { code: `SUP-${token}`, name: `Test Supplier ${token}` },
  });
  const location = await prisma.location.create({
    data: { code: `LOC-${token}`, name: `Warehouse ${token}`, supplierId: supplier.id },
  });
  const config: SupplierProfileConfig = {
    format: 'rimsource-wide-v1',
    locations: { main: location.code },
    skuFallback: { stripPrefix: 'X-' },
    excludeSkus: [],
    ...options.profile,
  };
  await prisma.supplierMappingProfile.create({ data: { supplierId: supplier.id, config } });

  const product = await prisma.product.create({
    data: { title: `Sync Wheel ${token}`, slug: `sync-wheel-${token}`, status: 'ACTIVE' },
  });

  const supplierSku = (i: number) => `S-${token}-${i}`;
  const variants: SupplierFixture['variants'] = [];
  for (const [i, onHand] of options.stock.entries()) {
    const variant = await prisma.variant.create({
      data: {
        productId: product.id,
        sku: `V-${token}-${i}`,
        mpn: `MPN-${token}-${i}`,
        priceMinor: 10000,
        inventoryItem: { create: { levels: { create: { locationId: location.id, onHand } } } },
      },
      include: { inventoryItem: true },
    });
    const inventoryItemId = variant.inventoryItem!.id;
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
    variants.push({ id: variant.id, sku: variant.sku, mpn: variant.mpn!, inventoryItemId });

    if (options.link) {
      await prisma.supplierProduct.create({
        data: {
          supplierId: supplier.id,
          variantId: variant.id,
          supplierSku: supplierSku(i),
          supplierMpn: variant.mpn,
          costMinor: options.costMinor ?? 1000,
        },
      });
    }
  }

  return { token, supplier, location, variants, supplierSku };
}

/** A wide-format (rimsource-wide-v1) file for a fixture whose location key is `main`. */
export function wideCsv(
  rows: Array<{ sku: string; mpn?: string; cost?: string; qty: string | number }>,
) {
  const lines = ['part_number,mfr_part_no,description,cost,qty_main'];
  for (const row of rows) {
    lines.push([row.sku, row.mpn ?? '', 'Test wheel', row.cost ?? '', String(row.qty)].join(','));
  }
  return { originalname: 'stock.csv', buffer: Buffer.from(lines.join('\n'), 'utf8') };
}

export async function onHandOf(prisma: PrismaService, inventoryItemId: string, locationId: string) {
  const level = await prisma.inventoryLevel.findUniqueOrThrow({
    where: { inventoryItemId_locationId: { inventoryItemId, locationId } },
  });
  return level.onHand;
}

/** Sum of ledger deltas for a level — must always equal its on_hand. */
export async function ledgerSum(
  prisma: PrismaService,
  inventoryItemId: string,
  locationId: string,
) {
  const sum = await prisma.inventoryLedgerEntry.aggregate({
    where: { inventoryItemId, locationId },
    _sum: { delta: true },
  });
  return sum._sum.delta ?? 0;
}
