import { describe, expect, it } from 'vitest';
import type { StorefrontVariant } from '@pgautohub/shared/browser';
import {
  chooseOption,
  findVariant,
  initialVariant,
  isCombinationAvailable,
} from './variant-select';

const v = (
  id: string,
  options: Record<string, string>,
  status: StorefrontVariant['status'] = 'IN_STOCK',
) => ({
  id,
  sku: id.toUpperCase(),
  mpn: null,
  gtin: null,
  options,
  status,
  priceMinor: status === 'UNAVAILABLE' ? null : 10_000,
  compareAtMinor: null,
  currency: 'USD',
});

const variants: StorefrontVariant[] = [
  v('a', { Size: '18', Finish: 'Black' }, 'OUT_OF_STOCK'),
  v('b', { Size: '18', Finish: 'Silver' }),
  v('c', { Size: '20', Finish: 'Black' }),
  v('d', { Size: '20', Finish: 'Silver' }, 'UNAVAILABLE'),
];

describe('initialVariant', () => {
  it('honours ?variant=, else picks the first in stock', () => {
    expect(initialVariant(variants, 'c')?.id).toBe('c');
    expect(initialVariant(variants, 'nope')?.id).toBe('b');
    expect(initialVariant([variants[0]!])?.id).toBe('a');
    expect(initialVariant([])).toBeUndefined();
  });
});

describe('choosing options', () => {
  it('finds the exact combination', () => {
    expect(findVariant(variants, { Size: '20', Finish: 'Black' })?.id).toBe('c');
  });

  it('keeps other choices when the combination exists, otherwise falls back', () => {
    expect(chooseOption(variants, { Size: '18', Finish: 'Black' }, 'Size', '20')?.id).toBe('c');
    const only = variants.filter((x) => x.id !== 'c');
    expect(chooseOption(only, { Size: '18', Finish: 'Black' }, 'Size', '20')?.id).toBe('d');
  });

  it('marks unavailable combinations', () => {
    expect(
      isCombinationAvailable(variants, { Size: '20', Finish: 'Silver' }, 'Finish', 'Black'),
    ).toBe(true);
    expect(
      isCombinationAvailable(variants, { Size: '20', Finish: 'Black' }, 'Finish', 'Silver'),
    ).toBe(false);
  });
});
