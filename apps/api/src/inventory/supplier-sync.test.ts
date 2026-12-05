import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOB_NAMES, type AdminActor, type AdminRole, type DomainEvent } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
} from '../../test/harness';
import {
  createSupplierFixture,
  ledgerSum,
  onHandOf,
  wideCsv,
  type SupplierFixture,
} from '../../test/inventory-fixtures';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { DomainEventsService } from '../common/domain-events.service';
import { StorageService } from '../common/storage.service';
import { SupplierSyncService } from './supplier-sync.service';
import { SupplierProfilesService } from './supplier-profiles.service';
import { changeLevel, lockOrCreateLevel } from './inventory-ledger';

/**
 * M4 exit criteria for supplier sync: dry run, anomaly halt, per-supplier
 * isolation, ledger, rollback — each proven against the real database.
 */

let h: Harness;
let sync: SupplierSyncService;
let profiles: SupplierProfilesService;
let dispatcher: JobDispatcherService;
let events: DomainEventsService;
let owner: AdminActor;
let ownerCookie: string;

function asActor(admin: { id: string; email: string; role: AdminRole }): AdminActor {
  return { type: 'ADMIN', id: admin.id, email: admin.email, role: admin.role };
}

async function analyzeFile(f: SupplierFixture, file: ReturnType<typeof wideCsv>, actor = owner) {
  const run = await sync.start(actor, f.supplier.id, file);
  return sync.analyze(run.id);
}

async function applyRun(runId: string, actor: AdminActor = owner) {
  await sync.requestApply(actor, runId);
  await dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: runId, actorId: actor.id });
  return h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: runId } });
}

async function rollbackRun(runId: string, actor: AdminActor = owner) {
  await sync.requestRollback(actor, runId);
  await dispatcher.dispatch(JOB_NAMES.rollbackSupplierSync, {
    syncRunId: runId,
    actorId: actor.id,
  });
  return h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: runId } });
}

async function stock(f: SupplierFixture) {
  return Promise.all(f.variants.map((v) => onHandOf(h.prisma, v.inventoryItemId, f.location.id)));
}

/** A file restating every linked variant's stock, with overrides by index. */
function restate(
  f: SupplierFixture,
  qty: Record<number, number>,
  base: number[],
  cost?: Record<number, string>,
) {
  return wideCsv(
    f.variants.map((v, i) => ({
      sku: f.supplierSku(i),
      mpn: v.mpn,
      qty: qty[i] ?? base[i]!,
      cost: cost?.[i] ?? '10.00',
    })),
  );
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  sync = h.app.get(SupplierSyncService);
  profiles = h.app.get(SupplierProfilesService);
  dispatcher = h.app.get(JobDispatcherService);
  events = h.app.get(DomainEventsService);
  const admin = await createAdmin(h.prisma, 'OWNER');
  owner = asActor(admin);
  ownerCookie = await loginAdmin(h.app, admin.email);
});

afterAll(async () => {
  await h.close();
});

describe('dry run, then apply', () => {
  it('analyze writes only the report; apply writes stock, ledger, links and audit together', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [10, 10, 10, 10, 10], link: true });
    const run = await analyzeFile(f, restate(f, { 0: 4, 1: 15 }, [10, 10, 10, 10, 10]));

    expect(run.status).toBe('PREVIEW_READY');
    expect(run.changedCount).toBe(2);
    const report = run.report as { levelChanges: Array<{ sku: string; from: number; to: number }> };
    expect(report.levelChanges.map((c) => [c.sku, c.from, c.to]).sort()).toEqual(
      [
        [f.variants[0]!.sku, 10, 4],
        [f.variants[1]!.sku, 10, 15],
      ].sort(),
    );
    // Dry run: nothing moved, nothing ledgered.
    expect(await stock(f)).toEqual([10, 10, 10, 10, 10]);
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { syncRunId: run.id } })).toBe(0);

    const seen: DomainEvent[] = [];
    const off = events.onAny((e) => seen.push(e));
    const applied = await applyRun(run.id);
    off();

    expect(applied.status).toBe('APPLIED');
    expect(await stock(f)).toEqual([4, 15, 10, 10, 10]);

    const ledger = await h.prisma.inventoryLedgerEntry.findMany({ where: { syncRunId: run.id } });
    expect(ledger.map((e) => [e.sku, e.delta, e.onHandAfter, e.reason]).sort()).toEqual(
      [
        [f.variants[0]!.sku, -6, 4, 'SUPPLIER_SYNC'],
        [f.variants[1]!.sku, 5, 15, 'SUPPLIER_SYNC'],
      ].sort(),
    );
    expect(ledger.every((e) => e.actorId === owner.id)).toBe(true);
    for (const v of f.variants) {
      expect(await ledgerSum(h.prisma, v.inventoryItemId, f.location.id)).toBe(
        await onHandOf(h.prisma, v.inventoryItemId, f.location.id),
      );
    }

    const audit = await h.prisma.auditLog.findFirst({
      where: {
        subjectType: 'supplier_sync_run',
        subjectId: run.id,
        action: 'supplier_sync.applied',
      },
    });
    expect(audit?.actorId).toBe(owner.id);

    const links = await h.prisma.supplierProduct.findMany({ where: { supplierId: f.supplier.id } });
    expect(links.every((l) => l.lastSyncSource === `sync:${run.id}` && l.costMinor === 1000)).toBe(
      true,
    );

    expect(seen.filter((e) => e.name === 'inventory.changed')).toHaveLength(2);
    expect(seen.some((e) => e.name === 'sync.applied')).toBe(true);
  });

  it('sums duplicate rows and duplicate MPNs per location, and falls back to the SKU transform', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [0, 0, 0] });
    const [v0, v1, v2] = f.variants;
    const run = await analyzeFile(
      f,
      wideCsv([
        // Same part twice: 3 + 4.
        { sku: 'PART-A', mpn: v0!.mpn, qty: 3 },
        { sku: 'PART-A', mpn: v0!.mpn, qty: 4 },
        // Two different supplier SKUs with one MPN: 2 + 5 on one variant.
        { sku: 'PART-B1', mpn: v1!.mpn, qty: 2 },
        { sku: 'PART-B2', mpn: v1!.mpn.toLowerCase(), qty: 5 },
        // No MPN: matched by stripping the "X-" prefix from the supplier SKU.
        { sku: `X-${v2!.sku}`, qty: 9 },
        { sku: 'NOBODY-KNOWS-ME', mpn: 'NO-SUCH-MPN', qty: 1 },
      ]),
    );
    expect(run.status).toBe('PREVIEW_READY');
    const rows = (
      run.report as {
        rows: Array<{
          supplierSku: string;
          action: string;
          matchedBy?: string;
          mergedRows?: number[];
        }>;
      }
    ).rows;
    expect(rows.find((r) => r.supplierSku === 'PART-A')?.mergedRows).toEqual([3]);
    expect(rows.find((r) => r.supplierSku === `X-${v2!.sku}`)?.matchedBy).toBe('sku_fallback');
    expect(rows.find((r) => r.supplierSku === 'NOBODY-KNOWS-ME')?.action).toBe('unmatched');
    expect(run.unmatchedCount).toBe(1);

    await applyRun(run.id);
    expect(await stock(f)).toEqual([7, 7, 9]);
    // The unmatched row is stored without a variant so later runs can report it.
    const unmatched = await h.prisma.supplierProduct.findUniqueOrThrow({
      where: {
        supplierId_supplierSku: { supplierId: f.supplier.id, supplierSku: 'NOBODY-KNOWS-ME' },
      },
    });
    expect(unmatched.variantId).toBeNull();
  });

  it('leaves excluded SKUs and rows with bad cells untouched', async () => {
    const f = await createSupplierFixture(h.prisma, {
      stock: [5, 5, 5, 5, 5, 5],
      link: true,
      profile: { excludeSkus: [] },
    });
    await h.prisma.supplierMappingProfile.update({
      where: { supplierId: f.supplier.id },
      data: {
        config: {
          format: 'rimsource-wide-v1',
          locations: { main: f.location.code },
          skuFallback: {},
          excludeSkus: [f.variants[0]!.sku],
        },
      },
    });
    const run = await analyzeFile(
      f,
      wideCsv(
        f.variants.map((v, i) => ({ sku: f.supplierSku(i), mpn: v.mpn, qty: i === 1 ? '2.5' : 8 })),
      ),
    );
    expect(run.status).toBe('PREVIEW_READY');
    expect(run.excludedCount).toBe(1);
    expect(run.errorCount).toBe(1);
    await applyRun(run.id);
    expect(await stock(f)).toEqual([5, 5, 8, 8, 8, 8]);
  });

  it('marks an unreadable file FAILED without writing anything', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [5], link: true });
    const run = await sync.start(owner, f.supplier.id, {
      originalname: 'wrong.csv',
      buffer: Buffer.from('sku,quantity\nA,1\n'),
    });
    const analyzed = await sync.analyze(run.id);
    expect(analyzed.status).toBe('FAILED');
    expect(analyzed.failureNote).toMatch(/missing column\(s\) part_number, qty_main/);
    await expect(sync.requestApply(owner, run.id)).rejects.toThrow(/FAILED/);
  });
});

describe('anomaly halt (mandatory, no override)', () => {
  it('halts when >30% of in-stock levels would zero out, and a halted run can never be applied', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [10, 10, 10, 10, 10], link: true });
    const seen: string[] = [];
    const off = events.on('sync.halted', (e) => seen.push(...e.payload.anomalies));
    const run = await analyzeFile(f, restate(f, { 0: 0, 1: 0, 2: 0 }, [10, 10, 10, 10, 10]));
    off();

    expect(run.status).toBe('HALTED');
    expect((run.anomalies as Array<{ code: string }>).map((a) => a.code)).toEqual([
      'mass_zero_out',
    ]);
    expect(seen).toEqual(['mass_zero_out']);
    await expect(sync.requestApply(owner, run.id)).rejects.toThrow(/halted by an anomaly check/);

    // Even a forged apply job finds nothing to apply.
    await expect(
      dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: run.id, actorId: owner.id }),
    ).rejects.toThrow(/HALTED/);
    expect(await stock(f)).toEqual([10, 10, 10, 10, 10]);
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { syncRunId: run.id } })).toBe(0);
  });

  it('halts on a high error rate', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1, 1, 1, 1, 1], link: true });
    const run = await analyzeFile(
      f,
      wideCsv(
        f.variants.map((v, i) => ({ sku: f.supplierSku(i), mpn: v.mpn, qty: i < 3 ? 'lots' : 2 })),
      ),
    );
    expect(run.status).toBe('HALTED');
    expect((run.anomalies as Array<{ code: string }>).map((a) => a.code)).toEqual(['error_rate']);
  });

  it('halts on large cost swings', async () => {
    const f = await createSupplierFixture(h.prisma, {
      stock: [3, 3, 3, 3, 3],
      link: true,
      costMinor: 1000,
    });
    // 10.00 → 25.00 is a 150% swing, on 3 of 3 cost changes.
    const run = await analyzeFile(
      f,
      restate(f, {}, [3, 3, 3, 3, 3], { 0: '25.00', 1: '25.00', 2: '25.00' }),
    );
    expect(run.status).toBe('HALTED');
    expect((run.anomalies as Array<{ code: string }>).map((a) => a.code)).toEqual(['cost_swings']);
    const costs = await h.prisma.supplierProduct.findMany({ where: { supplierId: f.supplier.id } });
    expect(costs.every((c) => c.costMinor === 1000)).toBe(true);
  });

  it('halts when the file is missing too many known products (truncated file)', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: Array(12).fill(2), link: true });
    const run = await analyzeFile(
      f,
      wideCsv(
        f.variants.slice(0, 7).map((v, i) => ({ sku: f.supplierSku(i), mpn: v.mpn, qty: 2 })),
      ),
    );
    expect(run.status).toBe('HALTED');
    expect(run.missingCount).toBe(5);
    expect((run.anomalies as Array<{ code: string }>).map((a) => a.code)).toEqual([
      'missing_products',
    ]);
  });

  it('re-checks at apply time: a preview that was clean halts if stock moved since', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: Array(10).fill(10), link: true });
    // Zeroes 3 of 10 in-stock levels: exactly 30%, allowed.
    const base = Array(10).fill(10);
    const run = await analyzeFile(f, restate(f, { 0: 0, 1: 0, 2: 0 }, base));
    expect(run.status).toBe('PREVIEW_READY');

    // Meanwhile one other level sells out: now 3 of 9 in-stock = 33%.
    await h.prisma.$transaction(async (tx) => {
      const v = f.variants[9]!;
      const level = await lockOrCreateLevel(tx, v.inventoryItemId, f.location.id);
      await changeLevel(tx, {
        level,
        inventoryItemId: v.inventoryItemId,
        variantId: v.id,
        sku: v.sku,
        locationId: f.location.id,
        locationCode: f.location.code,
        toOnHand: 0,
        reason: 'ADJUSTMENT',
        actor: owner,
      });
    });

    await sync.requestApply(owner, run.id);
    await expect(
      dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: run.id, actorId: owner.id }),
    ).rejects.toThrow(/halted/i);
    const after = await h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.status).toBe('HALTED');
    expect((await stock(f)).slice(0, 3)).toEqual([10, 10, 10]);
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { syncRunId: run.id } })).toBe(0);
  });

  it('refuses to apply a stored file that changed after the preview (checksum mismatch)', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [5, 5], link: true });
    const run = await analyzeFile(f, restate(f, { 0: 6 }, [5, 5]));
    expect(run.status).toBe('PREVIEW_READY');

    // Someone with storage access swaps the object for a different file.
    const swapped = restate(f, { 0: 999, 1: 999 }, [5, 5]);
    await h.app.get(StorageService).put(run.storageKey, swapped.buffer, 'text/csv');

    await sync.requestApply(owner, run.id);
    await expect(
      dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: run.id, actorId: owner.id }),
    ).rejects.toThrow(/checksum/i);
    const after = await h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.status).toBe('FAILED');
    expect(await stock(f)).toEqual([5, 5]);
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { syncRunId: run.id } })).toBe(0);
  });
});

describe('supplier isolation (A never touches B)', () => {
  it("ignores B's SKUs and MPNs in A's file; B's stock and rows are untouched", async () => {
    const a = await createSupplierFixture(h.prisma, { stock: [6], link: true });
    const b = await createSupplierFixture(h.prisma, { stock: [9, 9], link: true, costMinor: 777 });
    const bLinksBefore = await h.prisma.supplierProduct.findMany({
      where: { supplierId: b.supplier.id },
      orderBy: { supplierSku: 'asc' },
    });

    const run = await analyzeFile(
      a,
      wideCsv([
        { sku: a.supplierSku(0), mpn: a.variants[0]!.mpn, qty: 6 },
        // B's variant by MPN, and B's own supplier SKU strings.
        { sku: 'A-OWN-SKU', mpn: b.variants[0]!.mpn, qty: 0, cost: '1.00' },
        { sku: b.supplierSku(1), mpn: b.variants[1]!.mpn, qty: 999, cost: '1.00' },
        // B's variant via the SKU fallback.
        { sku: `X-${b.variants[1]!.sku}`, qty: 0 },
      ]),
    );
    expect(run.status).toBe('PREVIEW_READY');
    const rows = (
      run.report as { rows: Array<{ supplierSku: string; action: string; message?: string }> }
    ).rows;
    const refused = rows.filter((r) => r.message?.includes('carried by another supplier'));
    expect(refused.map((r) => r.supplierSku).sort()).toEqual(
      ['A-OWN-SKU', b.supplierSku(1), `X-${b.variants[1]!.sku}`].sort(),
    );

    await applyRun(run.id);
    expect(await stock(b)).toEqual([9, 9]);
    const bLinksAfter = await h.prisma.supplierProduct.findMany({
      where: { supplierId: b.supplier.id },
      orderBy: { supplierSku: 'asc' },
    });
    expect(bLinksAfter).toEqual(bLinksBefore);
    // A gained no link to any of B's variants.
    expect(
      await h.prisma.supplierProduct.count({
        where: { supplierId: a.supplier.id, variantId: { in: b.variants.map((v) => v.id) } },
      }),
    ).toBe(0);
    expect(
      await h.prisma.inventoryLedgerEntry.count({
        where: { syncRunId: run.id, locationId: b.location.id },
      }),
    ).toBe(0);
  });

  it("refuses a profile that maps A's file to B's warehouse", async () => {
    const a = await createSupplierFixture(h.prisma, { stock: [1] });
    const b = await createSupplierFixture(h.prisma, { stock: [1] });
    await expect(
      profiles.putProfile(owner, a.supplier.id, {
        format: 'rimsource-wide-v1',
        locations: { main: a.location.code, other: b.location.code },
        skuFallback: {},
        excludeSkus: [],
      }),
    ).rejects.toThrow(/does not own/);
  });

  it('fails a run whose stored profile was tampered to point at another warehouse', async () => {
    const a = await createSupplierFixture(h.prisma, { stock: [4], link: true });
    const b = await createSupplierFixture(h.prisma, { stock: [4] });
    const run = await sync.start(
      owner,
      a.supplier.id,
      wideCsv([{ sku: a.supplierSku(0), qty: 50 }]),
    );
    await h.prisma.supplierMappingProfile.update({
      where: { supplierId: a.supplier.id },
      data: {
        config: {
          format: 'rimsource-wide-v1',
          locations: { main: b.location.code },
          skuFallback: {},
          excludeSkus: [],
        },
      },
    });
    const analyzed = await sync.analyze(run.id);
    expect(analyzed.status).toBe('FAILED');
    expect(analyzed.failureNote).toMatch(/does not own/);
    expect(await stock(b)).toEqual([4]);
  });

  it("is enforced by the database too: a run's ledger row at another supplier's location is rejected", async () => {
    const a = await createSupplierFixture(h.prisma, { stock: [1] });
    const b = await createSupplierFixture(h.prisma, { stock: [1] });
    const run = await h.prisma.supplierSyncRun.create({
      data: { supplierId: a.supplier.id, filename: 'x.csv', storageKey: 'x', checksum: 'x' },
    });
    const v = b.variants[0]!;
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: {
          inventoryItemId: v.inventoryItemId,
          variantId: v.id,
          sku: v.sku,
          locationId: b.location.id,
          locationCode: b.location.code,
          delta: 5,
          onHandAfter: 6,
          reason: 'SUPPLIER_SYNC',
          syncRunId: run.id,
          actorType: 'SYSTEM',
        },
      }),
    ).rejects.toThrow(/may not write stock at location/);
  });
});

describe('rollback', () => {
  it('reverses a run with compensating ledger rows, clamps at zero, and restores costs', async () => {
    const f = await createSupplierFixture(h.prisma, {
      stock: [10, 10, 10, 10, 10],
      link: true,
      costMinor: 1000,
    });
    const run = await analyzeFile(
      f,
      restate(f, { 0: 4, 1: 15 }, [10, 10, 10, 10, 10], { 2: '11.00' }),
    );
    await applyRun(run.id);
    expect(await stock(f)).toEqual([4, 15, 10, 10, 10]);

    // After the sync, 12 of variant 1's 15 sell.
    await h.prisma.$transaction(async (tx) => {
      const v = f.variants[1]!;
      const level = await lockOrCreateLevel(tx, v.inventoryItemId, f.location.id);
      await changeLevel(tx, {
        level,
        inventoryItemId: v.inventoryItemId,
        variantId: v.id,
        sku: v.sku,
        locationId: f.location.id,
        locationCode: f.location.code,
        toOnHand: 3,
        reason: 'ADJUSTMENT',
        actor: owner,
      });
    });

    const rolledBack = await rollbackRun(run.id);
    expect(rolledBack.status).toBe('ROLLED_BACK');
    // 4 → 10 (+6); 3 − 5 would be −2, so it stops at 0.
    expect(await stock(f)).toEqual([10, 0, 10, 10, 10]);

    const compensating = await h.prisma.inventoryLedgerEntry.findMany({
      where: { syncRunId: run.id, reason: 'SYNC_ROLLBACK' },
    });
    expect(compensating.map((e) => [e.sku, e.delta]).sort()).toEqual(
      [
        [f.variants[0]!.sku, 6],
        [f.variants[1]!.sku, -3],
      ].sort(),
    );
    expect(compensating.every((e) => e.reversesEntryId)).toBe(true);
    // The originals are still there: history is appended, never rewritten.
    expect(
      await h.prisma.inventoryLedgerEntry.count({
        where: { syncRunId: run.id, reason: 'SUPPLIER_SYNC' },
      }),
    ).toBe(2);
    for (const v of f.variants) {
      expect(await ledgerSum(h.prisma, v.inventoryItemId, f.location.id)).toBe(
        await onHandOf(h.prisma, v.inventoryItemId, f.location.id),
      );
    }
    const cost = await h.prisma.supplierProduct.findUniqueOrThrow({
      where: {
        supplierId_supplierSku: { supplierId: f.supplier.id, supplierSku: f.supplierSku(2) },
      },
    });
    expect(cost.costMinor).toBe(1000);

    await expect(sync.requestRollback(owner, run.id)).rejects.toThrow(/ROLLED_BACK/);
  });

  it('undoes only the latest applied run, and never applies an older file over a newer one', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [10, 10, 10, 10, 10], link: true });
    const base = [10, 10, 10, 10, 10];
    const older = await analyzeFile(f, restate(f, { 0: 8 }, base));
    const first = await analyzeFile(f, restate(f, { 0: 9 }, base));
    await applyRun(first.id);
    const second = await analyzeFile(f, restate(f, { 0: 7 }, [9, 10, 10, 10, 10]));
    await applyRun(second.id);

    await expect(sync.requestRollback(owner, first.id)).rejects.toThrow(/roll that back first/);
    expect(
      (await h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: first.id } })).status,
    ).toBe('APPLIED');

    // The run analyzed before both was superseded.
    await sync.requestApply(owner, older.id);
    await expect(
      dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: older.id, actorId: owner.id }),
    ).rejects.toThrow(/Superseded/);
    expect(await stock(f)).toEqual([7, 10, 10, 10, 10]);

    await rollbackRun(second.id);
    await rollbackRun(first.id);
    expect(await stock(f)).toEqual([10, 10, 10, 10, 10]);
  });
});

describe('state machine and authority', () => {
  it('of three concurrent confirmations exactly one succeeds', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [2], link: true });
    const run = await analyzeFile(f, wideCsv([{ sku: f.supplierSku(0), qty: 3 }]));
    const results = await Promise.allSettled([
      sync.requestApply(owner, run.id),
      sync.requestApply(owner, run.id),
      sync.requestApply(owner, run.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('refuses STAFF at the service: start, apply, rollback, profile edit', async () => {
    const staff = asActor(await createAdmin(h.prisma, 'STAFF'));
    const f = await createSupplierFixture(h.prisma, { stock: [2], link: true });
    await expect(sync.start(staff, f.supplier.id, wideCsv([{ sku: 'a', qty: 1 }]))).rejects.toThrow(
      /supplier:sync/,
    );
    const run = await analyzeFile(f, wideCsv([{ sku: f.supplierSku(0), qty: 3 }]));
    await expect(sync.requestApply(staff, run.id)).rejects.toThrow(/supplier:sync/);
    await expect(sync.requestRollback(staff, run.id)).rejects.toThrow(/supplier:sync/);
    await expect(
      profiles.putProfile(staff, f.supplier.id, {
        format: 'rimsource-wide-v1',
        locations: { main: f.location.code },
        skuFallback: {},
        excludeSkus: [],
      }),
    ).rejects.toThrow(/supplier:write/);
  });

  it('a requester demoted after confirming cannot have the apply run', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const f = await createSupplierFixture(h.prisma, { stock: [2], link: true });
    const run = await analyzeFile(f, wideCsv([{ sku: f.supplierSku(0), qty: 30 }]), asActor(admin));
    await sync.requestApply(asActor(admin), run.id);
    await h.prisma.adminUser.update({ where: { id: admin.id }, data: { role: 'STAFF' } });

    await expect(
      dispatcher.dispatch(JOB_NAMES.applySupplierSync, { syncRunId: run.id, actorId: admin.id }),
    ).rejects.toThrow(/supplier:sync/);
    expect(
      (await h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: run.id } })).status,
    ).toBe('FAILED');
    expect(await stock(f)).toEqual([2]);
  });
});

describe('rollback authority', () => {
  it('a rollback queued by an admin deactivated since leaves the run applied and stock as it was', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const f = await createSupplierFixture(h.prisma, { stock: [5], link: true });
    const run = await analyzeFile(f, wideCsv([{ sku: f.supplierSku(0), qty: 8 }]), asActor(admin));
    await applyRun(run.id, asActor(admin));
    await sync.requestRollback(asActor(admin), run.id);
    await h.prisma.adminUser.update({ where: { id: admin.id }, data: { isActive: false } });

    await expect(
      dispatcher.dispatch(JOB_NAMES.rollbackSupplierSync, { syncRunId: run.id, actorId: admin.id }),
    ).rejects.toThrow(/deactivated/);
    const after = await h.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(after.status).toBe('APPLIED');
    expect(after.failureNote).toMatch(/Rollback refused/);
    expect(await stock(f)).toEqual([8]);
  });
});

describe('HTTP', () => {
  it('uploads a file (201) and refuses STAFF (403) on every sync route', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1], link: true });
    const file = wideCsv([{ sku: f.supplierSku(0), qty: 2 }]);
    const created = await http(h.app)
      .post(`/api/v1/suppliers/${f.supplier.id}/sync-runs`)
      .set('Cookie', ownerCookie)
      .attach('file', file.buffer, 'stock.csv')
      .expect(201);
    expect(created.body.status).toBe('ANALYZING');

    const staff = await createAdmin(h.prisma, 'STAFF');
    const staffCookie = await loginAdmin(h.app, staff.email);
    await http(h.app)
      .post(`/api/v1/suppliers/${f.supplier.id}/sync-runs`)
      .set('Cookie', staffCookie)
      .attach('file', file.buffer, 'stock.csv')
      .expect(403);
    await http(h.app)
      .post(`/api/v1/sync-runs/${created.body.id}/apply`)
      .set('Cookie', staffCookie)
      .expect(403);
    await http(h.app)
      .post(`/api/v1/sync-runs/${created.body.id}/rollback`)
      .set('Cookie', staffCookie)
      .expect(403);
    await http(h.app)
      .put(`/api/v1/suppliers/${f.supplier.id}/profile`)
      .set('Cookie', staffCookie)
      .send({ format: 'rimsource-wide-v1', locations: { main: f.location.code } })
      .expect(403);
    // Reading is allowed: STAFF holds supplier:read.
    await http(h.app)
      .get(`/api/v1/sync-runs/${created.body.id}`)
      .set('Cookie', staffCookie)
      .expect(200);
  });

  it('rejects a profile body with unknown keys (no way to smuggle in an override)', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1] });
    await http(h.app)
      .put(`/api/v1/suppliers/${f.supplier.id}/profile`)
      .set('Cookie', ownerCookie)
      .send({
        format: 'rimsource-wide-v1',
        locations: { main: f.location.code },
        skipAnomalyHalt: true,
      })
      .expect(400);
  });

  it('lists sync runs with the same number of queries for 2 runs as for 6', async () => {
    const f = await createSupplierFixture(h.prisma, { stock: [1], link: true });
    const makeRuns = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await h.prisma.supplierSyncRun.create({
          data: {
            supplierId: f.supplier.id,
            filename: `r${i}.csv`,
            storageKey: 'k',
            checksum: 'c',
            report: { rows: [] },
          },
        });
      }
    };
    const count = async () => {
      let n = 0;
      const off = h.prisma.onQuery((e) => {
        if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
      });
      const res = await http(h.app)
        .get(`/api/v1/sync-runs?supplierId=${f.supplier.id}&perPage=100`)
        .set('Cookie', ownerCookie)
        .expect(200);
      off();
      expect(res.body.items[0]).not.toHaveProperty('report');
      return n;
    };
    await makeRuns(2);
    const withTwo = await count();
    await makeRuns(4);
    const withSix = await count();
    expect(withSix).toBe(withTwo);
    expect(withTwo).toBeLessThanOrEqual(8);
  });
});
