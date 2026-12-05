import { describe, expect, it } from 'vitest';
import { money } from '../money';
import {
  addCartLineSchema,
  idempotencyKeySchema,
  placeOrderSchema,
  shippingRateSchema,
  updateCheckoutSchema,
  usAddressSchema,
} from '../schemas/checkout';
import { parseJobPayload, JOB_NAMES } from '../jobs';
import {
  type ShippingRateRule,
  orderTotals,
  quantityRuleViolation,
  shippingOptions,
} from './rules';

const wheels = { minQuantity: 4, quantityStep: 4 };

describe('quantityRuleViolation', () => {
  it('wheels: 4, 8, 12 are fine; 1–3, 5–7 and 10 are not', () => {
    for (const q of [4, 8, 12, 100]) expect(quantityRuleViolation(q, wheels)).toBeNull();
    for (const q of [1, 2, 3]) expect(quantityRuleViolation(q, wheels)).toMatch(/at least 4/);
    for (const q of [5, 6, 7, 10]) expect(quantityRuleViolation(q, wheels)).toMatch(/sets of 4/);
  });

  it('min and step can differ', () => {
    const rule = { minQuantity: 2, quantityStep: 3 };
    expect(quantityRuleViolation(2, rule)).toBeNull();
    expect(quantityRuleViolation(5, rule)).toBeNull();
    expect(quantityRuleViolation(4, rule)).toMatch(/steps of 3/);
  });

  it('refuses non-integers, zero, negatives and more than the line cap', () => {
    const any = { minQuantity: 1, quantityStep: 1 };
    for (const q of [0, -4, 1.5, Number.NaN, 101])
      expect(quantityRuleViolation(q, any)).not.toBeNull();
  });
});

const rate = (overrides: Partial<ShippingRateRule>): ShippingRateRule => ({
  id: overrides.id ?? 'r',
  name: overrides.name ?? 'Rate',
  kind: 'FLAT',
  amountMinor: 1000,
  currency: 'USD',
  minSubtotalMinor: null,
  maxSubtotalMinor: null,
  minWeightGrams: null,
  maxWeightGrams: null,
  freeOverMinor: null,
  ...overrides,
});

describe('shippingOptions', () => {
  const rates = [
    rate({ id: 'flat', name: 'Flat', amountMinor: 1500 }),
    rate({
      id: 'small',
      name: 'Small order',
      kind: 'PRICE',
      amountMinor: 799,
      maxSubtotalMinor: 5000,
    }),
    rate({ id: 'big', name: 'Big order', kind: 'PRICE', amountMinor: 0, minSubtotalMinor: 5000 }),
    rate({ id: 'light', name: 'Light', kind: 'WEIGHT', amountMinor: 900, maxWeightGrams: 2000 }),
    rate({ id: 'heavy', name: 'Freight', kind: 'WEIGHT', amountMinor: 9000, minWeightGrams: 2000 }),
    rate({ id: 'free', name: 'Standard', amountMinor: 999, freeOverMinor: 9900 }),
    rate({ id: 'cad', name: 'Canada', currency: 'CAD' }),
  ];

  it('price bands are min-inclusive, max-exclusive', () => {
    const at = (subtotal: number) =>
      shippingOptions(rates, { subtotal: money(subtotal), weightGrams: 500 }).map((o) => o.rateId);
    expect(at(4999)).toContain('small');
    expect(at(4999)).not.toContain('big');
    expect(at(5000)).toContain('big');
    expect(at(5000)).not.toContain('small');
  });

  it('weight bands apply only when the weight is known', () => {
    const ids = (weightGrams: number | null) =>
      shippingOptions(rates, { subtotal: money(1000), weightGrams }).map((o) => o.rateId);
    expect(ids(1999)).toContain('light');
    expect(ids(2000)).toContain('heavy');
    expect(ids(null)).not.toContain('light');
    expect(ids(null)).not.toContain('heavy');
  });

  it('the free threshold zeroes the rate; other currencies never apply; cheapest first', () => {
    const options = shippingOptions(rates, { subtotal: money(9900), weightGrams: 500 });
    expect(options.find((o) => o.rateId === 'free')!.amount).toEqual(money(0));
    expect(options.map((o) => o.rateId)).not.toContain('cad');
    const amounts = options.map((o) => o.amount.amountMinor);
    expect(amounts).toEqual([...amounts].sort((a, b) => a - b));
  });
});

describe('orderTotals', () => {
  it('adds lines, shipping and tax in integer cents', () => {
    const totals = orderTotals({
      lineTotals: [money(80_000), money(1_999)],
      shipping: money(1_500),
      tax: money(5_740),
      currency: 'USD',
    });
    expect(totals.subtotal).toEqual(money(81_999));
    expect(totals.total).toEqual(money(89_239));
  });

  it('takes a discount off the merchandise only, never below zero (M7)', () => {
    const totals = orderTotals({
      lineTotals: [money(80_000)],
      discount: money(8_000),
      shipping: money(1_500),
      tax: money(5_040),
      currency: 'USD',
    });
    expect(totals.discount).toEqual(money(8_000));
    expect(totals.total).toEqual(money(78_540));
    expect(() =>
      orderTotals({
        lineTotals: [money(1_000)],
        discount: money(1_001),
        shipping: money(0),
        tax: money(0),
        currency: 'USD',
      }),
    ).toThrow(RangeError);
  });

  it('refuses mixed currencies', () => {
    expect(() =>
      orderTotals({
        lineTotals: [money(1, 'CAD')],
        shipping: money(0),
        tax: money(0),
        currency: 'USD',
      }),
    ).toThrow(/Currency mismatch/);
  });
});

describe('checkout schemas refuse what the server computes', () => {
  it('cart lines carry a variant and a whole quantity — nothing else', () => {
    expect(addCartLineSchema.safeParse({ variantId: 'v', quantity: 4 }).success).toBe(true);
    expect(
      addCartLineSchema.safeParse({ variantId: 'v', quantity: 4, unitPriceMinor: 1 }).success,
    ).toBe(false);
    expect(addCartLineSchema.safeParse({ variantId: 'v', quantity: 4.5 }).success).toBe(false);
  });

  it('orders carry only the expected total; checkout updates no money at all', () => {
    expect(placeOrderSchema.safeParse({ expectedTotalMinor: 100, totalMinor: 1 }).success).toBe(
      false,
    );
    expect(placeOrderSchema.safeParse({ expectedTotalMinor: 1.5 }).success).toBe(false);
    expect(updateCheckoutSchema.safeParse({ shippingMinor: 0 }).success).toBe(false);
    expect(updateCheckoutSchema.safeParse({}).success).toBe(false);
  });

  it('addresses are US-only and well-formed', () => {
    const ok = {
      firstName: 'Pat',
      lastName: 'D',
      line1: '1 Main',
      city: 'Austin',
      region: 'TX',
      postalCode: '78701-1234',
      countryCode: 'US',
    };
    expect(usAddressSchema.safeParse(ok).success).toBe(true);
    expect(usAddressSchema.safeParse({ ...ok, countryCode: 'CA' }).success).toBe(false);
    expect(usAddressSchema.safeParse({ ...ok, region: 'ZZ' }).success).toBe(false);
    expect(usAddressSchema.safeParse({ ...ok, postalCode: '7870' }).success).toBe(false);
  });

  it('idempotency keys are long enough to be unguessable per checkout', () => {
    expect(idempotencyKeySchema.safeParse('0f8fad5b-d9cb-469f-a165-70867728950e').success).toBe(
      true,
    );
    expect(idempotencyKeySchema.safeParse('short').success).toBe(false);
    expect(idempotencyKeySchema.safeParse('has spaces in it ok?').success).toBe(false);
  });

  it('rates: bounds belong to their kind, and must be ordered', () => {
    expect(shippingRateSchema.safeParse({ kind: 'FLAT', name: 'F', amountMinor: 1 }).success).toBe(
      true,
    );
    expect(
      shippingRateSchema.safeParse({ kind: 'FLAT', name: 'F', amountMinor: 1, minWeightGrams: 5 })
        .success,
    ).toBe(false);
    expect(
      shippingRateSchema.safeParse({
        kind: 'PRICE',
        name: 'P',
        amountMinor: 1,
        minSubtotalMinor: 500,
        maxSubtotalMinor: 100,
      }).success,
    ).toBe(false);
  });

  it('the expiry job takes no payload', () => {
    expect(parseJobPayload(JOB_NAMES.releaseExpiredReservations, {})).toEqual({});
    expect(() =>
      parseJobPayload(JOB_NAMES.releaseExpiredReservations, { olderThan: '2020-01-01' }),
    ).toThrow();
  });
});
