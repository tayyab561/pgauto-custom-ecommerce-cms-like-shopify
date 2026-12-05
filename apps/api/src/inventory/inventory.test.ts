import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  JOB_NAMES,
  gmcAvailability,
  schemaOrgAvailability,
  type AdminActor,
  type AdminRole,
  type DomainEvent,
} from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
} from '../../test/harness';
import { createSupplierFixture, ledgerSum, onHandOf } from '../../test/inventory-fixtures';
import { AuditService } from '../audit/audit.service';
import { DomainEventsService } from '../common/domain-events.service';
import { QueueService } from '../common/queue.service';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { InventoryService } from './inventory.service';
import { AvailabilityService } from './availability.service';

/**
 * M4: manual adjustments, the ledger's guarantees, and the one-truth
 * availability snapshot.
 */

let h: Harness;
let inventory: InventoryService;
let availability: AvailabilityService;
let dispatcher: JobDispatcherService;
let events: DomainEventsService;
let owner: AdminActor;
let ownerCookie: string;

function asActor(admin: { id: string; email: string; role: AdminRole }): AdminActor {
  return { type: 'ADMIN', id: admin.id, email: admin.email, role: admin.role };
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  inventory = h.app.get(InventoryService);
  availability = h.app.get(AvailabilityService);
  dispatcher = h.app.get(JobDispatcherService);
  events = h.app.get(DomainEventsService);
  const admin = await createAdmin(h.prisma, 'OWNER');
  owner = asActor(admin);
  ownerCookie = await loginAdmin(h.app, admin.email);
});

afterAll(async () => {
  await h.close();
});

describe('manual adjustments', () => {
  it('changes stock, appends a ledger row and an audit entry, then emits inventory.changed', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [5] });
    const v = f.variants[0]!;
    const seen: DomainEvent[] = [];
    const off = events.onAny((e) => seen.push(e));

    const result = await inventory.adjust(owner, {
      mode: 'delta',
      variantId: v.id,
      locationId: f.location.id,
      quantity: -2,
      note: 'damaged in transit',
    });
    off();

    expect(result.onHand).toBe(3);
    expect(result.ledgerEntry).toMatchObject({
      delta: -2,
      onHandAfter: 3,
      reason: 'ADJUSTMENT',
      note: 'damaged in transit',
      actorId: owner.id,
      syncRunId: null,
    });
    const audit = await h.prisma.auditLog.findFirst({
      where: { action: 'inventory.adjusted', subjectId: result.levelId },
    });
    expect(audit?.before).toEqual({ onHand: 5 });
    expect(seen.find((e) => e.name === 'inventory.changed')?.payload).toMatchObject({
      variantId: v.id,
      beforeOnHand: 5,
      afterOnHand: 3,
      reason: 'adjustment',
    });

    const set = await inventory.adjust(owner, {
      mode: 'set',
      variantId: v.id,
      locationId: f.location.id,
      quantity: 12,
      note: 'cycle count',
    });
    expect(set.ledgerEntry.delta).toBe(9);
    expect(await ledgerSum(h.prisma, v.inventoryItemId, f.location.id)).toBe(12);
  });

  it('refuses to go below zero, and a no-op', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1] });
    const base = { variantId: f.variants[0]!.id, locationId: f.location.id, note: 'x' };
    await expect(inventory.adjust(owner, { ...base, mode: 'delta', quantity: -2 })).rejects.toThrow(
      /-1 on hand/,
    );
    await expect(inventory.adjust(owner, { ...base, mode: 'set', quantity: 1 })).rejects.toThrow(
      /already has 1/,
    );
    expect(await onHandOf(h.prisma, f.variants[0]!.inventoryItemId, f.location.id)).toBe(1);
  });

  it('creates the level on first stock at a new location', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [0] });
    const other = await h.prisma.location.create({ data: { code: `NEW-${f.token}`, name: 'New' } });
    await inventory.adjust(owner, {
      mode: 'set',
      variantId: f.variants[0]!.id,
      locationId: other.id,
      quantity: 4,
      note: 'first stock',
    });
    expect(await onHandOf(h.prisma, f.variants[0]!.inventoryItemId, other.id)).toBe(4);
    expect(await ledgerSum(h.prisma, f.variants[0]!.inventoryItemId, other.id)).toBe(4);
  });

  it('rolls the stock change back if the audit entry cannot be written', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [7] });
    const audit = h.app.get(AuditService);
    const spy = vi.spyOn(audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    await expect(
      inventory.adjust(owner, {
        mode: 'delta',
        variantId: f.variants[0]!.id,
        locationId: f.location.id,
        quantity: 3,
        note: 'x',
      }),
    ).rejects.toThrow('audit down');
    spy.mockRestore();
    expect(await onHandOf(h.prisma, f.variants[0]!.inventoryItemId, f.location.id)).toBe(7);
    expect(await ledgerSum(h.prisma, f.variants[0]!.inventoryItemId, f.location.id)).toBe(7);
  });

  it('refuses roles without inventory:write, at the service and over HTTP', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [3] });
    const body = {
      mode: 'delta' as const,
      variantId: f.variants[0]!.id,
      locationId: f.location.id,
      quantity: 1,
      note: 'x',
    };
    for (const role of ['STAFF', 'FULFILLMENT'] as const) {
      const admin = await createAdmin(h.prisma, role);
      await expect(inventory.adjust(asActor(admin), body)).rejects.toThrow(/inventory:write/);
      const cookie = await loginAdmin(h.app, admin.email);
      await http(h.app)
        .post('/api/v1/inventory/adjustments')
        .set('Cookie', cookie)
        .send(body)
        .expect(403);
      // Both may read.
      await http(h.app).get('/api/v1/inventory/levels').set('Cookie', cookie).expect(200);
    }
    expect(await onHandOf(h.prisma, f.variants[0]!.inventoryItemId, f.location.id)).toBe(3);
  });

  it('validates the body: decimals, zero deltas and missing notes are 400s', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [3] });
    const base = { variantId: f.variants[0]!.id, locationId: f.location.id, note: 'x' };
    for (const body of [
      { ...base, mode: 'delta', quantity: 1.5 },
      { ...base, mode: 'delta', quantity: 0 },
      { ...base, mode: 'set', quantity: -1 },
      { ...base, mode: 'delta', quantity: 1, note: '' },
      { ...base, mode: 'delta', quantity: 1, reason: 'SUPPLIER_SYNC' },
    ]) {
      await http(h.app)
        .post('/api/v1/inventory/adjustments')
        .set('Cookie', ownerCookie)
        .send(body)
        .expect(400);
    }
  });
});

describe('the ledger', () => {
  it('refuses UPDATE, DELETE and TRUNCATE on every connection', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [2] });
    const entry = await h.prisma.inventoryLedgerEntry.findFirstOrThrow({
      where: { variantId: f.variants[0]!.id },
    });
    await expect(
      h.prisma.inventoryLedgerEntry.update({ where: { id: entry.id }, data: { delta: 999 } }),
    ).rejects.toThrow(/append-only/);
    await expect(h.prisma.inventoryLedgerEntry.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );
    await expect(h.prisma.$executeRawUnsafe('TRUNCATE inventory_ledger_entries')).rejects.toThrow(
      /append-only/,
    );
    const still = await h.prisma.inventoryLedgerEntry.findUniqueOrThrow({
      where: { id: entry.id },
    });
    expect(still.delta).toBe(2);
  });

  it('refuses rows that break its invariants', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [2] });
    const v = f.variants[0]!;
    const row = {
      inventoryItemId: v.inventoryItemId,
      variantId: v.id,
      sku: v.sku,
      locationId: f.location.id,
      locationCode: f.location.code,
      actorType: 'SYSTEM' as const,
    };
    // A sync row without a run, a manual row claiming a run, a zero change, a negative balance.
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: { ...row, delta: 1, onHandAfter: 3, reason: 'SUPPLIER_SYNC' },
      }),
    ).rejects.toThrow(/sync_run_matches_reason/);
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: { ...row, delta: 0, onHandAfter: 2, reason: 'ADJUSTMENT' },
      }),
    ).rejects.toThrow(/delta_nonzero/);
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: { ...row, delta: -3, onHandAfter: -1, reason: 'ADJUSTMENT' },
      }),
    ).rejects.toThrow(/on_hand_after_nonnegative/);
  });

  it('stock itself can never go negative', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [2] });
    await expect(
      h.prisma.inventoryLevel.updateMany({
        where: { inventoryItemId: f.variants[0]!.inventoryItemId },
        data: { onHand: -1 },
      }),
    ).rejects.toThrow(/on_hand_nonnegative/);
  });

  it('is the only path to on_hand: no source file but the two level helpers writes a level', () => {
    const root = join(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (
          name.endsWith('.ts') &&
          !name.endsWith('.test.ts') &&
          // inventory-ledger.ts writes on_hand; inventory-reservations.ts
          // (M5) writes reserved and is held to that by the test below.
          name !== 'inventory-ledger.ts' &&
          name !== 'inventory-reservations.ts'
        ) {
          const source = readFileSync(path, 'utf8');
          if (
            /inventoryLevel\.(update|updateMany|upsert|create|createMany|delete)\b|UPDATE\s+inventory_levels|INSERT\s+INTO\s+inventory_levels/i.test(
              source,
            )
          ) {
            offenders.push(relative(root, path));
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it('the reservation helper writes reserved and never on_hand', () => {
    const source = readFileSync(join(__dirname, 'inventory-reservations.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).toMatch(/SET reserved = reserved \+/);
    expect(code).not.toMatch(/on_hand\s*=|onHand\s*:|inventoryLevel\.(update|upsert|create)/);
  });

  it('lists entries newest first in a fixed number of queries', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1] });
    const v = f.variants[0]!;
    const count = async () => {
      let n = 0;
      const off = h.prisma.onQuery((e) => {
        if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
      });
      const res = await http(h.app)
        .get(`/api/v1/inventory/ledger?variantId=${v.id}&perPage=100`)
        .set('Cookie', ownerCookie)
        .expect(200);
      off();
      return { n, items: res.body.items as Array<{ delta: number }> };
    };
    const small = await count();
    for (let i = 0; i < 4; i++) {
      await inventory.adjust(owner, {
        mode: 'delta',
        variantId: v.id,
        locationId: f.location.id,
        quantity: 1,
        note: `+${i}`,
      });
    }
    const large = await count();
    expect(large.items).toHaveLength(5);
    expect(large.n).toBe(small.n);
    expect(small.n).toBeLessThanOrEqual(6);
  });
});

describe('levels list', () => {
  it('has no N+1: the same query count for 2 levels as for 6', async () => {
    const location = await h.prisma.location.create({
      data: { code: `LIST-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: 'List' },
    });
    const seed = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const f = await createSupplierFixture(h.prisma, { stock: [0] });
        await inventory.adjust(owner, {
          mode: 'set',
          variantId: f.variants[0]!.id,
          locationId: location.id,
          quantity: 1,
          note: 'list',
        });
      }
    };
    const count = async () => {
      let n = 0;
      const off = h.prisma.onQuery((e) => {
        if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
      });
      const res = await http(h.app)
        .get(`/api/v1/inventory/levels?locationId=${location.id}&perPage=100`)
        .set('Cookie', ownerCookie)
        .expect(200);
      off();
      return { n, total: res.body.total as number };
    };
    await seed(2);
    const two = await count();
    await seed(4);
    const six = await count();
    expect(six.total).toBe(6);
    expect(six.n).toBe(two.n);
    expect(two.n).toBeLessThanOrEqual(10);
  });
});

describe('availability: one truth for page, feed and cart', () => {
  it('a stock change reaches page and feed together, only through the refresh job', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [2] });
    const v = f.variants[0]!;
    await dispatcher.dispatch(JOB_NAMES.refreshAvailability, { variantIds: [v.id] });

    const render = async () => {
      const snapshot = (await availability.forVariants([v.id])).get(v.id)!;
      return {
        page: schemaOrgAvailability(snapshot.status),
        feed: gmcAvailability(snapshot.status),
        snapshot,
      };
    };
    const before = await render();
    expect(before).toMatchObject({ page: 'https://schema.org/InStock', feed: 'in_stock' });
    expect(before.snapshot).toMatchObject({
      availableQuantity: 2,
      priceMinor: 10000,
      currency: 'USD',
    });

    await inventory.adjust(owner, {
      mode: 'set',
      variantId: v.id,
      locationId: f.location.id,
      quantity: 0,
      note: 'sold out',
    });

    // Until the job runs, both still say the same (old) thing: they read one row.
    const stale = await render();
    expect([stale.page, stale.feed]).toEqual([before.page, before.feed]);

    const changed: string[] = [];
    const off = events.on('availability.changed', (e) => changed.push(...e.payload.variantIds));
    await dispatcher.dispatch(JOB_NAMES.refreshAvailability, { variantIds: [v.id] });
    off();
    expect(changed).toEqual([v.id]);

    const after = await render();
    expect(after).toMatchObject({ page: 'https://schema.org/OutOfStock', feed: 'out_of_stock' });
    expect(after.snapshot.locations).toEqual([{ code: f.location.code, available: 0 }]);
  });

  it('reads one query regardless of how many variants are asked for', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1, 2, 3, 4, 5, 6] });
    await availability.refresh({ variantIds: f.variants.map((v) => v.id) });
    const count = async (ids: string[]) => {
      let n = 0;
      const off = h.prisma.onQuery(() => (n += 1));
      await availability.forVariants(ids);
      off();
      return n;
    };
    expect(await count(f.variants.slice(0, 2).map((v) => v.id))).toBe(1);
    expect(await count(f.variants.map((v) => v.id))).toBe(1);
  });

  it('fails closed: a variant never refreshed is UNAVAILABLE (no offer, no feed item, no $0)', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [9] });
    const snapshot = (await availability.forVariants([f.variants[0]!.id])).get(f.variants[0]!.id)!;
    expect(snapshot.status).toBe('UNAVAILABLE');
    expect(schemaOrgAvailability(snapshot.status)).toBeNull();
    expect(gmcAvailability(snapshot.status)).toBeNull();
  });

  it('reflects product status and price, and rewrites only rows that changed', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [3, 3] });
    const ids = f.variants.map((v) => v.id);
    await availability.refresh({ variantIds: ids });
    expect((await availability.refresh({ variantIds: ids })).changed).toBe(0);

    const product = await h.prisma.variant.findUniqueOrThrow({
      where: { id: ids[0] },
      select: { productId: true },
    });
    await h.prisma.product.update({ where: { id: product.productId }, data: { status: 'DRAFT' } });
    await h.prisma.variant.update({ where: { id: ids[1] }, data: { priceMinor: 12345 } });
    const result = await availability.refresh({ productIds: [product.productId] });
    expect(result.changed).toBe(2);

    const snapshots = await availability.forVariants(ids);
    expect(snapshots.get(ids[0]!)!.status).toBe('UNAVAILABLE');
    expect(snapshots.get(ids[1]!)!.priceMinor).toBe(12345);
  });

  it('queues one batched refresh for a burst of stock events', async () => {
    const queue = h.app.get(QueueService);
    const spy = vi.spyOn(queue, 'enqueue');
    for (let i = 0; i < 5; i++) {
      events.emit('inventory.changed', {
        variantId: `burst-${i}`,
        sku: 'x',
        locationCode: 'x',
        beforeOnHand: 0,
        afterOnHand: 1,
        reason: 'adjustment',
        ledgerEntryId: 'x',
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const refreshCalls = spy.mock.calls.filter((call) => call[1] === JOB_NAMES.refreshAvailability);
    spy.mockRestore();
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]![2]).toEqual({
      variantIds: ['burst-0', 'burst-1', 'burst-2', 'burst-3', 'burst-4'],
    });
  });

  it('lists snapshots in a fixed number of queries', async () => {
    const count = async () => {
      let n = 0;
      const off = h.prisma.onQuery((e) => {
        if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
      });
      await http(h.app)
        .get('/api/v1/inventory/availability?perPage=100')
        .set('Cookie', ownerCookie)
        .expect(200);
      off();
      return n;
    };
    const f1 = await createSupplierFixture(h.prisma, { stock: [1] });
    await availability.refresh({ variantIds: f1.variants.map((v) => v.id) });
    const before = await count();
    const f2 = await createSupplierFixture(h.prisma, { stock: [1, 1, 1, 1] });
    await availability.refresh({ variantIds: f2.variants.map((v) => v.id) });
    expect(await count()).toBe(before);
  });
});
