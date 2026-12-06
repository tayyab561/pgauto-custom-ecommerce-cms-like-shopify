import { describe, expect, it } from 'vitest';
import { money } from '../money';
import {
  type DiscountRule,
  discountAmount,
  discountProblem,
  normalizeDiscountCode,
} from './discounts';

const rule = (over: Partial<DiscountRule> = {}): DiscountRule => ({
  code: 'SAVE10',
  kind: 'PERCENTAGE',
  value: 1000,
  currency: 'USD',
  minSubtotalMinor: null,
  usageLimit: null,
  startsAt: null,
  endsAt: null,
  isActive: true,
  ...over,
});
const now = new Date('2026-12-06T12:00:00Z');
const ctx = (subtotalMinor: number, usedCount = 0) => ({
  subtotal: money(subtotalMinor),
  now,
  usedCount,
});

describe('discount codes', () => {
  it('takes a percentage of the subtotal, rounded down', () => {
    expect(discountAmount(rule(), money(99_999))).toEqual(money(9_999));
  });

  it('takes a fixed amount, never more than the subtotal', () => {
    expect(discountAmount(rule({ kind: 'FIXED', value: 2_500 }), money(10_000))).toEqual(
      money(2_500),
    );
    expect(discountAmount(rule({ kind: 'FIXED', value: 50_000 }), money(10_000))).toEqual(
      money(10_000),
    );
  });

  it('accepts a valid code', () => {
    expect(discountProblem(rule(), ctx(10_000))).toBeNull();
  });

  it('names each reason a code cannot be used', () => {
    expect(discountProblem(rule({ isActive: false }), ctx(1))?.code).toBe('INACTIVE');
    expect(discountProblem(rule({ startsAt: new Date('2026-12-07') }), ctx(1))?.code).toBe(
      'NOT_STARTED',
    );
    expect(discountProblem(rule({ endsAt: now }), ctx(1))?.code).toBe('EXPIRED');
    expect(discountProblem(rule({ usageLimit: 3 }), ctx(1, 3))?.code).toBe('USAGE_LIMIT');
    expect(discountProblem(rule({ usageLimit: 3 }), ctx(1, 2))).toBeNull();
    expect(discountProblem(rule({ currency: 'EUR' }), ctx(1))?.code).toBe('CURRENCY');
    expect(discountProblem(rule({ minSubtotalMinor: 50_000 }), ctx(49_999))?.code).toBe(
      'MIN_SUBTOTAL',
    );
    expect(discountProblem(rule({ minSubtotalMinor: 50_000 }), ctx(50_000))).toBeNull();
  });

  it('states the minimum spend through the money utils, not float arithmetic (hardening 3)', () => {
    const problem = discountProblem(rule({ minSubtotalMinor: 12_345 }), ctx(100));
    expect(problem?.message).toBe('Spend at least $123.45 to use this code');
  });

  it('matches codes case-insensitively', () => {
    expect(normalizeDiscountCode('  save10 ')).toBe('SAVE10');
  });
});
