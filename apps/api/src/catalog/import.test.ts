import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  createSeededVariant,
  resetTestRedis,
  type Harness,
  RUN_TOKEN,
} from '../../test/harness';
import { ImportService } from './import.service';

/**
 * M3 exit criteria for CSV import: the two-phase dry-run must be real — analyze
 * writes nothing to the catalog, and only apply commits. One malformed row must
 * not discard the rest, and a malformed file must fail loudly, not silently
 * rewrite anything (the same discipline M4's supplier sync will inherit).
 */

let h: Harness;
let imports: ImportService;
let actor: Actor;

function csv(lines: string[]): { originalname: string; buffer: Buffer } {
  return { originalname: 'catalog.csv', buffer: Buffer.from(lines.join('\n'), 'utf8') };
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  imports = h.app.get(ImportService);
  const owner = await createAdmin(h.prisma, 'OWNER');
  actor = { type: 'ADMIN', id: owner.id, email: owner.email, role: 'OWNER' };
});

afterAll(async () => {
  await h.close();
});

describe('analyze (dry run)', () => {
  it('classifies rows and writes nothing to the catalog', async () => {
    const existing = await createSeededVariant(h.prisma, 10000);
    const newSku = `IMPORT-NEW-${RUN_TOKEN}`;

    const productsBefore = await h.prisma.product.count();
    const variantsBefore = await h.prisma.variant.count();

    const run = await imports.startImport(
      actor,
      csv([
        'sku,title,price_minor',
        `${existing.sku},Renamed Title,12500`,
        `${newSku},Brand New Wheel,24999`,
      ]),
    );
    const analyzed = await imports.analyze(run.id);

    expect(analyzed.status).toBe('PREVIEW_READY');
    expect(analyzed.createCount).toBe(1);
    expect(analyzed.updateCount).toBe(1);
    expect(analyzed.errorCount).toBe(0);

    // The decisive assertion: analyze is side-effect free on the catalog.
    expect(await h.prisma.product.count()).toBe(productsBefore);
    expect(await h.prisma.variant.count()).toBe(variantsBefore);
    const unchanged = await h.prisma.variant.findUniqueOrThrow({ where: { sku: existing.sku } });
    expect(unchanged.priceMinor).toBe(10000);
  });

  it('marks a decimal price as an error row without failing the others', async () => {
    const run = await imports.startImport(
      actor,
      csv([
        'sku,title,price_minor',
        `IMPORT-OK-${RUN_TOKEN},Good Row,1999`,
        `IMPORT-BAD-${RUN_TOKEN},Bad Row,19.99`,
      ]),
    );
    const analyzed = await imports.analyze(run.id);
    expect(analyzed.errorCount).toBe(1);
    expect(analyzed.createCount).toBe(1);

    const report = analyzed.report as unknown as Array<{
      sku: string;
      action: string;
      message?: string;
    }>;
    const bad = report.find((r) => r.sku === `IMPORT-BAD-${RUN_TOKEN}`);
    expect(bad?.action).toBe('error');
    expect(bad?.message).toMatch(/minor units/i);
  });

  it('fails the run when a required column is missing', async () => {
    const run = await imports.startImport(actor, csv(['sku,title', 'NOPRICE,No Price Column']));
    await expect(imports.analyze(run.id)).rejects.toThrow(/price_minor/i);

    const failed = await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.failureNote).toBeTruthy();
  });
});

describe('apply (commit)', () => {
  it('creates new products and updates existing variants, skipping error rows', async () => {
    const existing = await createSeededVariant(h.prisma, 5000);
    const newSku = `IMPORT-APPLY-${RUN_TOKEN}`;

    const run = await imports.startImport(
      actor,
      csv([
        'sku,title,price_minor',
        `${existing.sku},Keep Title,7777`,
        `${newSku},Imported Wheel,30000`,
        `,Missing Sku,1000`,
      ]),
    );
    await imports.analyze(run.id);
    await imports.requestApply(actor, run.id);
    const applied = await imports.apply(run.id, actor);

    expect(applied.status).toBe('APPLIED');
    expect(applied.createCount).toBe(1);
    expect(applied.updateCount).toBe(1);
    expect(applied.errorCount).toBe(1);

    const updated = await h.prisma.variant.findUniqueOrThrow({ where: { sku: existing.sku } });
    expect(updated.priceMinor).toBe(7777);
    const created = await h.prisma.variant.findUniqueOrThrow({ where: { sku: newSku } });
    expect(created.priceMinor).toBe(30000);

    const audit = await h.prisma.auditLog.findFirst({
      where: { subjectType: 'import_run', subjectId: run.id, action: 'import.applied' },
    });
    expect(audit).not.toBeNull();
  });

  it('refuses to apply a run that is not preview-ready', async () => {
    const run = await imports.startImport(
      actor,
      csv(['sku,title,price_minor', `IMPORT-RAW-${RUN_TOKEN},Raw,1000`]),
    );
    // Never analyzed, so still ANALYZING — apply must be refused.
    await expect(imports.requestApply(actor, run.id)).rejects.toThrow();
  });
});

describe('export', () => {
  it('produces the same column shape the importer accepts', async () => {
    await createSeededVariant(h.prisma, 4242);
    const out = await imports.exportCsv(actor);
    const header = out.split('\n')[0]!.trim();
    expect(header).toContain('sku');
    expect(header).toContain('price_minor');
    expect(out).toMatch(/4242/);
  });
});
