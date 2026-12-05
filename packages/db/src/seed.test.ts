import { afterAll, describe, expect, it } from 'vitest';
import { disconnectTestPrisma, testPrisma } from '../test/client';

const prisma = testPrisma();

afterAll(async () => {
  await disconnectTestPrisma();
});

describe('seed data', () => {
  it('loads 50 products across two locations and two suppliers', async () => {
    expect(await prisma.product.count()).toBe(50);
    expect(await prisma.location.count()).toBe(2);
    expect(await prisma.supplier.count()).toBe(2);

    const codes = (await prisma.location.findMany({ select: { code: true } })).map((l) => l.code);
    expect(codes.sort()).toEqual(['FL', 'TX']);
  });

  it('gives every variant an inventory level at every location', async () => {
    const locations = await prisma.location.count();
    const variants = await prisma.variant.count();
    expect(variants).toBeGreaterThan(0);

    expect(await prisma.inventoryItem.count()).toBe(variants);
    expect(await prisma.inventoryLevel.count()).toBe(variants * locations);

    const orphaned = await prisma.variant.count({ where: { inventoryItem: null } });
    expect(orphaned).toBe(0);
  });

  it('prices every variant as a positive integer with a currency', async () => {
    const bad = await prisma.variant.count({ where: { priceMinor: { lte: 0 } } });
    expect(bad).toBe(0);

    const currencies = await prisma.variant.findMany({
      select: { currency: true },
      distinct: ['currency'],
    });
    expect(currencies.map((c) => c.currency)).toEqual(['USD']);
  });

  it('gives every wheel variant an MPN — the primary supplier match key', async () => {
    const wheels = await prisma.variant.findMany({
      where: { sku: { startsWith: 'WHL-' } },
      select: { mpn: true },
    });
    expect(wheels.length).toBe(160);
    expect(wheels.every((v) => Boolean(v.mpn))).toBe(true);
  });

  it('keeps each supplier on its own SKUs', async () => {
    // The two dropship suppliers must never share variants; M4's sync
    // exclusion rules build on this separation.
    const rows = await prisma.supplierProduct.findMany({
      select: { supplier: { select: { code: true } }, variant: { select: { sku: true } } },
    });
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      const prefix = row.variant?.sku.split('-')[0];
      expect(row.supplier.code).toBe(prefix === 'WHL' ? 'RIMSOURCE' : 'AUTOCARE');
    }
  });

  it('gives every warehouse an owning supplier, and every supplier a profile for its own', async () => {
    const locations = await prisma.location.findMany({
      select: { code: true, supplier: { select: { code: true } } },
    });
    expect(Object.fromEntries(locations.map((l) => [l.code, l.supplier?.code]))).toEqual({
      FL: 'RIMSOURCE',
      TX: 'AUTOCARE',
    });

    const suppliers = await prisma.supplier.findMany({
      include: { mappingProfile: true, locations: { select: { code: true } } },
    });
    for (const supplier of suppliers) {
      const config = supplier.mappingProfile?.config as { locations: Record<string, string> };
      const owned = supplier.locations.map((l) => l.code);
      expect(Object.values(config.locations).every((code) => owned.includes(code))).toBe(true);
    }
  });

  it('records an opening ledger balance equal to every seeded level', async () => {
    const levels = await prisma.inventoryLevel.findMany({
      select: { inventoryItemId: true, locationId: true, onHand: true },
    });
    const sums = await prisma.inventoryLedgerEntry.groupBy({
      by: ['inventoryItemId', 'locationId'],
      where: { inventoryItemId: { in: levels.map((l) => l.inventoryItemId) } },
      _sum: { delta: true },
    });
    const byKey = new Map(sums.map((s) => [`${s.inventoryItemId}:${s.locationId}`, s._sum.delta]));
    const drifted = levels.filter(
      (l) => byKey.get(`${l.inventoryItemId}:${l.locationId}`) !== l.onHand,
    );
    expect(drifted).toEqual([]);
  });

  it('leaves some supplier rows without an MPN to exercise fallback matching', async () => {
    const withoutMpn = await prisma.supplierProduct.count({ where: { supplierMpn: null } });
    expect(withoutMpn).toBeGreaterThan(0);
  });

  it('builds a category tree whose paths agree with their parents', async () => {
    const categories = await prisma.category.findMany({
      select: { slug: true, path: true, parent: { select: { path: true } } },
    });
    expect(categories.length).toBeGreaterThan(0);

    for (const c of categories) {
      expect(c.path.startsWith('/')).toBe(true);
      expect(c.path.endsWith('/')).toBe(true);
      if (c.parent) expect(c.path.startsWith(c.parent.path)).toBe(true);
    }
  });
});
