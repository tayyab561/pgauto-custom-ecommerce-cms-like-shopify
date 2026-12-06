import type { StorefrontVariant } from '@pgautohub/shared/browser';

/**
 * Picking a variant from option choices on the product page. Pure: the
 * variants, their statuses and prices all come from the API payload.
 */

/** The variant to show first: `?variant=` if it names one, else the first in stock, else the first. */
export function initialVariant(
  variants: StorefrontVariant[],
  requestedId?: string,
): StorefrontVariant | undefined {
  return (
    variants.find((v) => v.id === requestedId) ??
    variants.find((v) => v.status === 'IN_STOCK') ??
    variants[0]
  );
}

/** The variant matching every chosen option value, if one exists. */
export function findVariant(
  variants: StorefrontVariant[],
  chosen: Record<string, string>,
): StorefrontVariant | undefined {
  const entries = Object.entries(chosen);
  return variants.find((variant) =>
    entries.every(([name, value]) => variant.options[name] === value),
  );
}

/**
 * Choosing `value` for option `name`: keep the other choices if that
 * combination exists, otherwise fall back to the first variant with this value.
 */
export function chooseOption(
  variants: StorefrontVariant[],
  current: Record<string, string>,
  name: string,
  value: string,
): StorefrontVariant | undefined {
  return (
    findVariant(variants, { ...current, [name]: value }) ??
    variants.find((variant) => variant.options[name] === value)
  );
}

/** Whether any variant offers this value alongside the other current choices. */
export function isCombinationAvailable(
  variants: StorefrontVariant[],
  current: Record<string, string>,
  name: string,
  value: string,
): boolean {
  const variant = findVariant(variants, { ...current, [name]: value });
  return variant !== undefined && variant.status !== 'UNAVAILABLE';
}
