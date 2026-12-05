import { describe, expect, it } from 'vitest';
import {
  combinationKey,
  generateCombinations,
  marginMinor,
  marginPercent,
  MAX_VARIANTS_PER_PRODUCT,
  TooManyVariantsError,
} from './variants';

describe('generateCombinations', () => {
  it('yields a single empty combination when there are no option types', () => {
    const combos = generateCombinations([]);
    expect(combos).toEqual([{ values: [], key: '' }]);
  });

  it('yields one combination per value for a single option type', () => {
    const combos = generateCombinations([{ name: 'Size', values: ['18"', '20"'] }]);
    expect(combos.map((c) => c.values)).toEqual([['18"'], ['20"']]);
  });

  it('produces the full cartesian product in option-type order', () => {
    const combos = generateCombinations([
      { name: 'Size', values: ['18', '20'] },
      { name: 'Finish', values: ['Matte', 'Gloss'] },
    ]);
    expect(combos.map((c) => c.values)).toEqual([
      ['18', 'Matte'],
      ['18', 'Gloss'],
      ['20', 'Matte'],
      ['20', 'Gloss'],
    ]);
  });

  it('counts 4 x 3 x 2 as 24 variants', () => {
    const combos = generateCombinations([
      { name: 'Size', values: ['17', '18', '19', '20'] },
      { name: 'Finish', values: ['Matte', 'Gloss', 'Chrome'] },
      { name: 'Bolt', values: ['5x112', '5x120'] },
    ]);
    expect(combos).toHaveLength(24);
  });

  it('ignores option types that have no values', () => {
    const combos = generateCombinations([
      { name: 'Size', values: ['18'] },
      { name: 'Finish', values: [] },
    ]);
    expect(combos.map((c) => c.values)).toEqual([['18']]);
  });

  it('throws TooManyVariantsError past the per-product limit', () => {
    const sixteen = Array.from({ length: 16 }, (_, i) => `v${i}`);
    // 16 x 16 = 256, above MAX_VARIANTS_PER_PRODUCT (250).
    expect(() =>
      generateCombinations([
        { name: 'A', values: sixteen },
        { name: 'B', values: sixteen },
      ]),
    ).toThrow(TooManyVariantsError);
  });

  it('allows exactly the limit', () => {
    const values = Array.from({ length: MAX_VARIANTS_PER_PRODUCT }, (_, i) => `v${i}`);
    expect(generateCombinations([{ name: 'A', values }])).toHaveLength(MAX_VARIANTS_PER_PRODUCT);
  });
});

describe('combinationKey', () => {
  it('matches the key attached to a generated combination', () => {
    const [combo] = generateCombinations([{ name: 'Size', values: ['18'] }]);
    expect(combinationKey(combo!.values)).toBe(combo!.key);
  });

  it('matches generated keys for multi-option combinations', () => {
    const combos = generateCombinations([
      { name: 'Size', values: ['18', '20'] },
      { name: 'Finish', values: ['Matte', 'Gloss'] },
    ]);
    for (const combo of combos) expect(combinationKey(combo.values)).toBe(combo.key);
  });

  it('keeps combinations distinct when values share boundaries', () => {
    // A plain join('') would make both of these "abc".
    expect(combinationKey(['ab', 'c'])).not.toBe(combinationKey(['a', 'bc']));
  });
});

describe('marginPercent', () => {
  it('returns the margin as a percentage of price, rounded to one decimal', () => {
    expect(marginPercent(10000, 6000)).toBe(40);
    expect(marginPercent(29999, 20000)).toBe(33.3);
  });

  it('is null when there is no cost', () => {
    expect(marginPercent(10000, null)).toBeNull();
  });

  it('is null when price is zero or negative', () => {
    expect(marginPercent(0, 100)).toBeNull();
    expect(marginPercent(-5, 100)).toBeNull();
  });
});

describe('marginMinor', () => {
  it('is price minus cost', () => {
    expect(marginMinor(10000, 6000)).toBe(4000);
  });

  it('can be negative when sold below cost', () => {
    expect(marginMinor(5000, 6000)).toBe(-1000);
  });

  it('is null when there is no cost', () => {
    expect(marginMinor(10000, null)).toBeNull();
  });
});
