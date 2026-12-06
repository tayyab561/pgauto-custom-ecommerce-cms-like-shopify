import { type Money, format, minMoney, money, percentageOf } from '../money';

/**
 * Discount codes as pure rules (M7, ADR 0002 v1: basic codes only —
 * percentage or fixed, a usage limit, a date window, a minimum subtotal; one
 * code per order, no stacking). The API applies them to server-side subtotals
 * only; the storefront can show the same reason the server enforces.
 *
 * A discount comes off the merchandise subtotal — never shipping, never tax.
 */

export const DISCOUNT_KINDS = ['PERCENTAGE', 'FIXED'] as const;
export type DiscountKind = (typeof DISCOUNT_KINDS)[number];

/**
 * Stripe refuses a USD charge below $0.50 (its minimum charge amount). An
 * order whose total would be smaller can't be paid, so it can't be placed.
 */
export const MIN_CHARGE_MINOR = 50;

export interface DiscountRule {
  code: string;
  kind: DiscountKind;
  /** PERCENTAGE: basis points (1000 = 10%). FIXED: minor units. */
  value: number;
  currency: string;
  minSubtotalMinor: number | null;
  usageLimit: number | null;
  startsAt: Date | null;
  endsAt: Date | null;
  isActive: boolean;
}

export type DiscountProblemCode =
  'INACTIVE' | 'NOT_STARTED' | 'EXPIRED' | 'USAGE_LIMIT' | 'MIN_SUBTOTAL' | 'CURRENCY';

export interface DiscountProblem {
  code: DiscountProblemCode;
  message: string;
}

/** Why this code can't be used on this subtotal right now, or null if it can. */
export function discountProblem(
  rule: DiscountRule,
  context: { subtotal: Money; now: Date; usedCount: number },
): DiscountProblem | null {
  if (!rule.isActive) return { code: 'INACTIVE', message: 'This code is not valid' };
  if (rule.startsAt && context.now < rule.startsAt) {
    return { code: 'NOT_STARTED', message: 'This code is not valid yet' };
  }
  if (rule.endsAt && context.now >= rule.endsAt) {
    return { code: 'EXPIRED', message: 'This code has expired' };
  }
  if (rule.usageLimit !== null && context.usedCount >= rule.usageLimit) {
    return { code: 'USAGE_LIMIT', message: 'This code has been used up' };
  }
  if (rule.currency !== context.subtotal.currency) {
    return { code: 'CURRENCY', message: `This code is not valid in ${context.subtotal.currency}` };
  }
  if (rule.minSubtotalMinor !== null && context.subtotal.amountMinor < rule.minSubtotalMinor) {
    return {
      code: 'MIN_SUBTOTAL',
      message: `Spend at least ${format(money(rule.minSubtotalMinor, rule.currency))} to use this code`,
    };
  }
  return null;
}

/** What the code takes off this subtotal: never more than the subtotal itself. */
export function discountAmount(rule: DiscountRule, subtotal: Money): Money {
  if (rule.kind === 'PERCENTAGE') return percentageOf(subtotal, rule.value);
  return minMoney(money(rule.value, subtotal.currency), subtotal);
}

/** Codes are matched case-insensitively: stored and compared upper case. */
export function normalizeDiscountCode(code: string): string {
  return code.trim().toUpperCase();
}
