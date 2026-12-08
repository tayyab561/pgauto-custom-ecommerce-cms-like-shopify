import { describe, expect, it } from 'vitest';
import {
  describeRateRule,
  emptyShippingRateFields,
  rateToFields,
  toShippingRatePayload,
  type ShippingRateRecord,
} from './shipping-rate-form';

const base = () => ({ ...emptyShippingRateFields(), name: 'Standard', amount: '9.99' });

describe('toShippingRatePayload', () => {
  it('builds a FLAT rate with no range fields (the schema is strict)', () => {
    const result = toShippingRatePayload({
      ...base(),
      freeOver: '99',
      minSubtotal: '10',
      minWeightGrams: '5',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      kind: 'FLAT',
      name: 'Standard',
      amountMinor: 999,
      currency: 'USD',
      freeOverMinor: 9900,
      isActive: true,
      position: 0,
    });
  });

  it('builds PRICE and WEIGHT rates with their ranges', () => {
    const price = toShippingRatePayload({
      ...base(),
      kind: 'PRICE',
      minSubtotal: '50',
      maxSubtotal: '',
    });
    expect(price.ok && price.value).toMatchObject({
      kind: 'PRICE',
      minSubtotalMinor: 5000,
      maxSubtotalMinor: null,
    });
    const weight = toShippingRatePayload({
      ...base(),
      kind: 'WEIGHT',
      minWeightGrams: '0',
      maxWeightGrams: '20000',
    });
    expect(weight.ok && weight.value).toMatchObject({
      kind: 'WEIGHT',
      minWeightGrams: 0,
      maxWeightGrams: 20000,
    });
  });

  it('refuses a range whose minimum is not below its maximum', () => {
    const result = toShippingRatePayload({
      ...base(),
      kind: 'PRICE',
      minSubtotal: '100',
      maxSubtotal: '100',
    });
    expect(!result.ok && result.errors.maxSubtotalMinor).toBeTruthy();
  });

  it('refuses a missing name, a bad amount and a bad position', () => {
    const result = toShippingRatePayload({ ...base(), name: ' ', amount: '9.999', position: '-1' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors)).toEqual(
      expect.arrayContaining(['name', 'amountMinor', 'position']),
    );
  });
});

describe('rates in the list', () => {
  const rate: ShippingRateRecord = {
    id: 'r1',
    name: 'Standard',
    kind: 'PRICE',
    amountMinor: 999,
    currency: 'USD',
    freeOverMinor: 9900,
    isActive: true,
    position: 1,
    minSubtotalMinor: null,
    maxSubtotalMinor: 5000,
    minWeightGrams: null,
    maxWeightGrams: null,
  };
  const usd = (m: number) => `$${(m / 100).toFixed(2)}`;

  it('describes when a rate applies (upper bounds are exclusive, like checkout)', () => {
    expect(describeRateRule(rate, usd)).toBe('Subtotal under $50.00; free from $99.00');
    expect(describeRateRule({ ...rate, kind: 'FLAT', freeOverMinor: null }, usd)).toBe(
      'Every order',
    );
    expect(
      describeRateRule(
        {
          ...rate,
          kind: 'WEIGHT',
          minWeightGrams: 1000,
          maxWeightGrams: null,
          freeOverMinor: null,
        },
        usd,
      ),
    ).toBe('Weight 1000 g and up');
  });

  it('round-trips a stored rate through the form', () => {
    const result = toShippingRatePayload(rateToFields(rate));
    expect(result.ok && result.value).toMatchObject({
      kind: 'PRICE',
      amountMinor: 999,
      freeOverMinor: 9900,
      maxSubtotalMinor: 5000,
      minSubtotalMinor: null,
      position: 1,
    });
  });
});
