import { type Money, add, money, subtract } from '../money';

/**
 * Cart and checkout rules as pure functions (M5). The API service layer calls
 * these with server-side data only — prices from the availability snapshot,
 * quantities after zod — so the same rule is testable without a database and
 * the storefront can render the same message the server enforces.
 */

/** Largest quantity one cart line may hold: 25 sets of 4. */
export const MAX_LINE_QUANTITY = 100;
/** Distinct variants per cart. A store selling sets of wheels never needs more. */
export const MAX_CART_LINES = 50;

/** How long a checkout holds stock before it is released for others. */
export const CHECKOUT_RESERVATION_MINUTES = 15;
/** How long a placed, unpaid order holds stock (M6 confirms payment inside it). */
export const ORDER_PAYMENT_WINDOW_MINUTES = 60;

export interface QuantityRule {
  /** Smallest quantity a line may hold (wheels: 4). */
  minQuantity: number;
  /** Quantities above the minimum go up in these steps (wheels: 4 → 4, 8, 12…). */
  quantityStep: number;
}

export const DEFAULT_QUANTITY_RULE: QuantityRule = { minQuantity: 1, quantityStep: 1 };

/**
 * Why this quantity can't be bought, or null if it can. Valid quantities are
 * min, min + step, min + 2·step, … up to MAX_LINE_QUANTITY.
 */
export function quantityRuleViolation(quantity: number, rule: QuantityRule): string | null {
  if (!Number.isSafeInteger(quantity) || quantity < 1) return 'Quantity must be a whole number';
  if (quantity > MAX_LINE_QUANTITY) return `At most ${MAX_LINE_QUANTITY} per line`;
  if (quantity < rule.minQuantity) return `Sold in quantities of at least ${rule.minQuantity}`;
  if ((quantity - rule.minQuantity) % rule.quantityStep !== 0) {
    return rule.minQuantity === rule.quantityStep
      ? `Sold in sets of ${rule.quantityStep}`
      : `Sold as ${rule.minQuantity}, then in steps of ${rule.quantityStep}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shipping: rule-based rates (ADR 0002 — dropship, so no carrier quoting).
// ---------------------------------------------------------------------------

export const SHIPPING_RATE_KINDS = ['FLAT', 'WEIGHT', 'PRICE'] as const;
export type ShippingRateKind = (typeof SHIPPING_RATE_KINDS)[number];

export interface ShippingRateRule {
  id: string;
  name: string;
  kind: ShippingRateKind;
  amountMinor: number;
  currency: string;
  /** PRICE: applies when min ≤ subtotal < max (either bound may be open). */
  minSubtotalMinor: number | null;
  maxSubtotalMinor: number | null;
  /** WEIGHT: applies when min ≤ weight < max (either bound may be open). */
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
  /** Any kind: free when the subtotal reaches this. */
  freeOverMinor: number | null;
}

export interface ShippingOption {
  rateId: string;
  name: string;
  amount: Money;
}

const within = (value: number, min: number | null, max: number | null) =>
  (min === null || value >= min) && (max === null || value < max);

/**
 * The rates a cart qualifies for, cheapest first. `weightGrams` is null when
 * any line's weight is unknown: weight-based rates then don't apply (failing
 * closed beats quoting a heavy set of wheels at the lightest band).
 */
export function shippingOptions(
  rates: readonly ShippingRateRule[],
  cart: { subtotal: Money; weightGrams: number | null },
): ShippingOption[] {
  const options: ShippingOption[] = [];
  for (const rate of rates) {
    if (rate.currency !== cart.subtotal.currency) continue;
    if (
      rate.kind === 'PRICE' &&
      !within(cart.subtotal.amountMinor, rate.minSubtotalMinor, rate.maxSubtotalMinor)
    ) {
      continue;
    }
    if (rate.kind === 'WEIGHT') {
      if (cart.weightGrams === null) continue;
      if (!within(cart.weightGrams, rate.minWeightGrams, rate.maxWeightGrams)) continue;
    }
    const free = rate.freeOverMinor !== null && cart.subtotal.amountMinor >= rate.freeOverMinor;
    options.push({
      rateId: rate.id,
      name: rate.name,
      amount: money(free ? 0 : rate.amountMinor, rate.currency),
    });
  }
  return options.sort(
    (a, b) =>
      a.amount.amountMinor - b.amount.amountMinor ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

export interface OrderTotals {
  subtotal: Money;
  discount: Money;
  shipping: Money;
  tax: Money;
  total: Money;
}

/**
 * Subtotal − discount + shipping + tax, all in one currency (add() throws on
 * a mismatch). The discount (M7) comes off the merchandise only and can't
 * exceed it.
 */
export function orderTotals(input: {
  lineTotals: readonly Money[];
  discount?: Money;
  shipping: Money;
  tax: Money;
  currency: string;
}): OrderTotals {
  const subtotal = input.lineTotals.reduce((sum, line) => add(sum, line), money(0, input.currency));
  const discount = input.discount ?? money(0, input.currency);
  if (discount.amountMinor < 0 || discount.amountMinor > subtotal.amountMinor) {
    throw new RangeError('A discount must be between zero and the subtotal');
  }
  return {
    subtotal,
    discount,
    shipping: input.shipping,
    tax: input.tax,
    total: add(add(subtract(subtotal, discount), input.shipping), input.tax),
  };
}

/**
 * The quantities a shopper may pick for a line, smallest first: min,
 * min + step, … up to MAX_LINE_QUANTITY, at most `limit` of them. The
 * storefront's quantity picker offers exactly these, so it can only ask for
 * what `quantityRuleViolation` accepts (the server still checks).
 */
export function quantityChoices(rule: QuantityRule, limit = 12): number[] {
  const step = Math.max(1, rule.quantityStep);
  const choices: number[] = [];
  for (
    let q = Math.max(1, rule.minQuantity);
    q <= MAX_LINE_QUANTITY && choices.length < limit;
    q += step
  ) {
    choices.push(q);
  }
  return choices;
}
