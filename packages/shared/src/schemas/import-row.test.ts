import { describe, expect, it } from 'vitest';
import { escapeCsvCell, importRowSchema, unescapeCsvCell } from './catalog';

const base = { sku: 'SKU-1', title: 'Wheel', price_minor: '19999' };

function firstError(row: Record<string, string>): string | undefined {
  const result = importRowSchema.safeParse(row);
  return result.success ? undefined : result.error.issues[0]?.message;
}

describe('importRowSchema', () => {
  it('parses a minimal row into integers', () => {
    const row = importRowSchema.parse(base);
    expect(row).toMatchObject({ sku: 'SKU-1', title: 'Wheel', price_minor: 19999 });
    expect(row.compare_at_minor).toBeUndefined();
  });

  it('names the missing column', () => {
    expect(firstError({ title: 'Wheel', price_minor: '1' })).toBe('Missing sku');
    expect(firstError({ sku: 'A', price_minor: '1' })).toBe('Missing title');
    expect(firstError({ sku: 'A', title: 'T', price_minor: '  ' })).toBe('Missing price_minor');
  });

  it('refuses a decimal in any money column, not only price', () => {
    expect(firstError({ ...base, price_minor: '19.99' })).toMatch(/minor units/);
    // Before hardening a decimal compare_at was silently turned into NULL,
    // wiping the existing compare-at price on update.
    expect(firstError({ ...base, compare_at_minor: '24.99' })).toMatch(
      /compare_at_minor.*minor units/,
    );
    expect(firstError({ ...base, cost_minor: '10.5' })).toMatch(/cost_minor/);
  });

  it('refuses negatives, non-numbers and absurd values', () => {
    expect(firstError({ ...base, cost_minor: '-100' })).toMatch(/negative/);
    expect(firstError({ ...base, weight_grams: 'heavy' })).toMatch(/not a number/);
    expect(firstError({ ...base, price_minor: '1e9' })).toMatch(/not a number/);
    expect(firstError({ ...base, price_minor: '999999999999' })).toMatch(/at most/);
  });

  it('treats a blank optional cell as "leave as is"', () => {
    const row = importRowSchema.parse({ ...base, compare_at_minor: '', mpn: '  ' });
    expect(row.compare_at_minor).toBeUndefined();
    expect(row.mpn).toBeUndefined();
  });

  it('accepts status in any case and refuses unknown values', () => {
    expect(importRowSchema.parse({ ...base, status: 'active' }).status).toBe('ACTIVE');
    expect(firstError({ ...base, status: 'published' })).toMatch(/DRAFT, ACTIVE or ARCHIVED/);
  });
});

describe('CSV formula escaping', () => {
  it('neutralises cells a spreadsheet would execute', () => {
    for (const payload of ['=HYPERLINK("http://evil")', '+1+1', '-2+3', '@SUM(A1)']) {
      expect(escapeCsvCell(payload)).toBe(`'${payload}`);
    }
    expect(escapeCsvCell('Matte Black 20"')).toBe('Matte Black 20"');
  });

  it('round-trips through the importer', () => {
    for (const value of ['=cmd', 'plain', "'quoted already", '-dash']) {
      expect(unescapeCsvCell(escapeCsvCell(value))).toBe(value);
    }
  });
});
