import { format, money, multiply } from '@pgautohub/shared/browser';

/** Display a price. Formatting lives in the shared money utils only. */
export function formatMoney(amountMinor: number, currency = 'USD'): string {
  return format(money(amountMinor, currency));
}

/** "$199.99" or "$199.99 – $249.99" for a product with differently priced variants. */
export function formatPriceRange(fromMinor: number, toMinor: number, currency = 'USD'): string {
  return fromMinor === toMinor
    ? formatMoney(fromMinor, currency)
    : `${formatMoney(fromMinor, currency)} – ${formatMoney(toMinor, currency)}`;
}

/** The quantity rule as a shopper reads it: "Sold in sets of 4". Null for single items. */
export function quantityRuleLabel(minQuantity: number, quantityStep: number): string | null {
  if (minQuantity <= 1 && quantityStep <= 1) return null;
  if (minQuantity === quantityStep) return `Sold in sets of ${quantityStep}`;
  return `Minimum ${minQuantity}, then in steps of ${quantityStep}`;
}

/**
 * "Set of 4: $1,199.96" — a display hint next to a per-unit price. The
 * multiplication goes through the shared money utils; the cart computes the
 * real line total on the server.
 */
export function formatSetPrice(unitMinor: number, quantity: number, currency = 'USD'): string {
  return format(multiply(money(unitMinor, currency), quantity));
}
