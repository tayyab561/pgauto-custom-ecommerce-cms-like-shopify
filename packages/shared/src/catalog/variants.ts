/**
 * Variant generation from option combinations.
 *
 * A product with Size(4) x Finish(3) x Bolt Pattern(2) has 24 variants. The
 * cartesian product is computed here, pure and testable, rather than inside a
 * service where it would be hard to exercise at the edges.
 */

export interface OptionTypeInput {
  name: string;
  values: string[];
}

export interface VariantCombination {
  /** One value per option type, in the order the option types were given. */
  values: string[];
  /** Stable key for matching an existing variant to a combination. */
  key: string;
}

/** Guards against a UI mistake generating a combinatorial explosion. */
export const MAX_VARIANTS_PER_PRODUCT = 250;

export class TooManyVariantsError extends Error {
  constructor(requested: number) {
    super(
      `That combination would create ${requested} variants, above the limit of ${MAX_VARIANTS_PER_PRODUCT}`,
    );
    this.name = 'TooManyVariantsError';
  }
}

export function combinationKey(values: string[]): string {
  // Values are joined with a unit separator so a value containing the
  // delimiter cannot forge a different combination's key.
  return values.join('');
}

export function generateCombinations(optionTypes: OptionTypeInput[]): VariantCombination[] {
  const usable = optionTypes.filter((type) => type.values.length > 0);
  if (usable.length === 0) return [{ values: [], key: combinationKey([]) }];

  const total = usable.reduce((count, type) => count * type.values.length, 1);
  if (total > MAX_VARIANTS_PER_PRODUCT) throw new TooManyVariantsError(total);

  let combinations: string[][] = [[]];
  for (const type of usable) {
    const next: string[][] = [];
    for (const prefix of combinations) {
      for (const value of type.values) next.push([...prefix, value]);
    }
    combinations = next;
  }

  return combinations.map((values) => ({ values, key: combinationKey(values) }));
}

/**
 * Margin as a percentage of price, computed on read and never stored — a
 * stored margin is a third number that can disagree with the two it derives
 * from. Returns null when there is no cost or the price is zero.
 */
export function marginPercent(priceMinor: number, costMinor: number | null): number | null {
  if (costMinor === null || priceMinor <= 0) return null;
  return Math.round(((priceMinor - costMinor) / priceMinor) * 1000) / 10;
}

export function marginMinor(priceMinor: number, costMinor: number | null): number | null {
  if (costMinor === null) return null;
  return priceMinor - costMinor;
}
