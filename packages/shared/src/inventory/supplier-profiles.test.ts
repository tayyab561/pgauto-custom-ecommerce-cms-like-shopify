import { describe, expect, it } from 'vitest';
import {
  SYNC_ANOMALY_LIMITS,
  applySkuFallback,
  detectSyncAnomalies,
  requiredSupplierColumns,
  skuMatchesPattern,
  supplierProfileConfigSchema,
  supplierRowSchema,
  type SyncStats,
} from './supplier-profiles';

const wide = supplierProfileConfigSchema.parse({
  format: 'rimsource-wide-v1',
  locations: { fl: 'FL', tx: 'TX' },
});
const long = supplierProfileConfigSchema.parse({
  format: 'autocare-long-v1',
  locations: { DAL: 'TX' },
});

function firstError(result: { success: boolean; error?: { issues: Array<{ message: string }> } }) {
  return result.success ? undefined : result.error?.issues[0]?.message;
}

describe('supplierProfileConfigSchema', () => {
  it('defaults fallback and exclusions', () => {
    expect(wide.skuFallback).toEqual({});
    expect(wide.excludeSkus).toEqual([]);
  });

  it('refuses unknown keys, unknown formats and empty location maps', () => {
    expect(supplierProfileConfigSchema.safeParse({ ...wide, autoApply: true }).success).toBe(false);
    expect(supplierProfileConfigSchema.safeParse({ ...wide, format: 'xlsx' }).success).toBe(false);
    expect(supplierProfileConfigSchema.safeParse({ ...wide, locations: {} }).success).toBe(false);
  });

  it('refuses keys that differ only by case and regex-like exclusion patterns', () => {
    expect(
      supplierProfileConfigSchema.safeParse({ ...wide, locations: { fl: 'FL', FL: 'TX' } }).success,
    ).toBe(false);
    expect(
      supplierProfileConfigSchema.safeParse({ ...wide, excludeSkus: ['(a+)+$'] }).success,
    ).toBe(false);
  });
});

describe('wide-format rows (rimsource-wide-v1)', () => {
  const schema = supplierRowSchema(wide);

  it('reads a full row, cost in dollars to integer cents', () => {
    const row = schema.parse({
      part_number: 'RS-1',
      mfr_part_no: 'MPN1',
      description: 'Wheel',
      cost: '$1,234.5',
      qty_fl: '7',
      qty_tx: '0',
    });
    expect(row).toEqual({
      supplierSku: 'RS-1',
      supplierMpn: 'MPN1',
      title: 'Wheel',
      costMinor: 123450,
      quantities: [
        { locationCode: 'FL', quantity: 7 },
        { locationCode: 'TX', quantity: 0 },
      ],
    });
  });

  it('treats blank optional cells as absent', () => {
    const row = schema.parse({ part_number: 'RS-1', cost: '', qty_fl: '1', qty_tx: '2' });
    expect(row.costMinor).toBeUndefined();
    expect(row.supplierMpn).toBeUndefined();
  });

  it.each([
    [{ qty_fl: '-1' }, /qty_fl/],
    [{ qty_fl: '2.5' }, /whole number/],
    [{ qty_fl: '' }, /Missing qty_fl/],
    [{ qty_fl: '100001' }, /at most/],
    [{ cost: '12.345' }, /amount like/],
    [{ cost: '-5' }, /amount like/],
    [{ part_number: '' }, /Missing part_number/],
  ])('rejects bad cell %o', (patch, message) => {
    const result = schema.safeParse({ part_number: 'RS-1', qty_fl: '1', qty_tx: '1', ...patch });
    expect(firstError(result)).toMatch(message);
  });

  it('requires a qty column per mapped location', () => {
    expect(requiredSupplierColumns(wide)).toEqual(['part_number', 'qty_fl', 'qty_tx']);
  });
});

describe('long-format rows (autocare-long-v1)', () => {
  const schema = supplierRowSchema(long);

  it('maps the warehouse through the profile, case-insensitively', () => {
    const row = schema.parse({ item: 'AC1', warehouse: 'dal', qty: '4', unit_cost_cents: '899' });
    expect(row.quantities).toEqual([{ locationCode: 'TX', quantity: 4 }]);
    expect(row.costMinor).toBe(899);
  });

  it('rejects an unmapped warehouse and a decimal cents column', () => {
    expect(firstError(schema.safeParse({ item: 'AC1', warehouse: 'NYC', qty: '1' }))).toMatch(
      /not mapped/,
    );
    expect(
      firstError(
        schema.safeParse({ item: 'AC1', warehouse: 'DAL', qty: '1', unit_cost_cents: '8.99' }),
      ),
    ).toMatch(/whole cents/);
  });
});

describe('matching helpers', () => {
  it('applies the fallback transform only as configured', () => {
    expect(applySkuFallback('rs-whl-001', { stripPrefix: 'RS-', uppercase: true })).toBe('WHL-001');
    expect(applySkuFallback('WHL-001-OLD', { stripSuffix: '-old' })).toBe('WHL-001');
    expect(applySkuFallback('X-1', {})).toBe('X-1');
  });

  it('matches exclusion globs literally apart from *', () => {
    expect(skuMatchesPattern('CLR-123', 'clr-*')).toBe(true);
    expect(skuMatchesPattern('WHL.1', 'WHL.1')).toBe(true);
    expect(skuMatchesPattern('WHLX1', 'WHL.1')).toBe(false);
    expect(skuMatchesPattern('ABC', 'B*')).toBe(false);
  });
});

describe('detectSyncAnomalies', () => {
  const clean: SyncStats = {
    totalRows: 100,
    errorRows: 0,
    inStockLevels: 100,
    zeroedLevels: 0,
    knownLinked: 100,
    missingLinked: 0,
    costChanges: 0,
    costSwings: 0,
  };
  const codes = (stats: Partial<SyncStats>) =>
    detectSyncAnomalies({ ...clean, ...stats }).map((a) => a.code);

  it('passes a clean file', () => {
    expect(codes({})).toEqual([]);
  });

  it('halts when more than 30% of in-stock levels would zero out', () => {
    expect(codes({ zeroedLevels: 30 })).toEqual([]);
    expect(codes({ zeroedLevels: 31 })).toEqual(['mass_zero_out']);
    // A single sell-out never halts, even on a tiny supplier.
    expect(codes({ inStockLevels: 2, zeroedLevels: 1 })).toEqual([]);
    expect(codes({ inStockLevels: 3, zeroedLevels: 3 })).toEqual(['mass_zero_out']);
  });

  it('halts on error rate, truncation and cost swings', () => {
    expect(codes({ errorRows: 21 })).toEqual(['error_rate']);
    expect(codes({ missingLinked: 31 })).toEqual(['missing_products']);
    expect(codes({ knownLinked: 5, missingLinked: 5 })).toEqual([]);
    expect(codes({ costChanges: 20, costSwings: 3 })).toEqual(['cost_swings']);
    expect(codes({ costChanges: 40, costSwings: 3 })).toEqual([]);
  });

  it('keeps the halt thresholds where the architecture says', () => {
    expect(SYNC_ANOMALY_LIMITS.zeroOutPercent).toBe(30);
  });
});
