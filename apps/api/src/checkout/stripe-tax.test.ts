import { describe, expect, it } from 'vitest';
import { money } from '@pgautohub/shared';
import type { RedisService } from '../common/redis.service';
import { StripeTaxCalculator, type StripeTaxApi } from './stripe-tax';
import { TaxAddressError, type TaxRequest } from './tax';

/** Stripe Tax mapping and caching against a fake client: no network. */

function fakeStripe() {
  const calls: { calculations: unknown[]; transactions: unknown[]; reversals: unknown[] } = {
    calculations: [],
    transactions: [],
    reversals: [],
  };
  const api: StripeTaxApi = {
    tax: {
      calculations: {
        create: (params) => {
          calls.calculations.push(params);
          return Promise.resolve({
            id: `taxcalc_${calls.calculations.length}`,
            tax_amount_exclusive: 6_895,
            currency: 'usd',
          });
        },
      },
      transactions: {
        createFromCalculation: (params, options) => {
          calls.transactions.push({ params, options });
          return Promise.resolve({ id: 'tax_txn_1' });
        },
        createReversal: (params, options) => {
          calls.reversals.push({ params, options });
          return Promise.resolve({ id: `tax_rev_${calls.reversals.length}` });
        },
      },
    },
  };
  return { api, calls };
}

function fakeRedis() {
  const store = new Map<string, string>();
  const redis = {
    client: {
      get: (key: string) => Promise.resolve(store.get(key) ?? null),
      set: (key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      },
    },
  };
  // A two-method stand-in for the ioredis client the calculator uses.
  return { redis: redis as unknown as RedisService, store };
}

const request: TaxRequest = {
  scope: 'checkout_1',
  currency: 'USD',
  lines: [{ variantId: 'v1', sku: 'WHL-1', quantity: 4, amount: money(100_000) }],
  shipping: money(1_500),
  shipTo: {
    firstName: 'Pat',
    lastName: 'Driver',
    line1: '100 Main St',
    city: 'Orlando',
    region: 'FL',
    postalCode: '32801',
    countryCode: 'US',
  },
};

describe('StripeTaxCalculator', () => {
  it('sends tax-exclusive minor amounts, shipping separately, and the ship-to address', async () => {
    const { api, calls } = fakeStripe();
    const result = await new StripeTaxCalculator(api, fakeRedis().redis).calculate(request);
    expect(result).toEqual({ tax: money(6_895), provider: 'stripe', reference: 'taxcalc_1' });
    expect(calls.calculations[0]).toEqual({
      currency: 'usd',
      line_items: [
        { amount: 100_000, quantity: 4, reference: 'WHL-1:v1', tax_behavior: 'exclusive' },
      ],
      shipping_cost: { amount: 1_500, tax_behavior: 'exclusive' },
      customer_details: {
        address: {
          line1: '100 Main St',
          city: 'Orlando',
          state: 'FL',
          postal_code: '32801',
          country: 'US',
        },
        address_source: 'shipping',
      },
    });
  });

  it('reuses the cached calculation for the same cart and address, not for a different one', async () => {
    const { api, calls } = fakeStripe();
    const calculator = new StripeTaxCalculator(api, fakeRedis().redis);
    const first = await calculator.calculate(request);
    const again = await calculator.calculate(request);
    expect(again).toEqual(first);
    expect(calls.calculations).toHaveLength(1);
    await calculator.calculate({ ...request, shipTo: { ...request.shipTo, postalCode: '78701' } });
    expect(calls.calculations).toHaveLength(2);
  });

  it('never shares a calculation between two checkouts, even with identical carts', async () => {
    // A calculation becomes a tax transaction at most once: a second order
    // reusing it would fail to record its tax.
    const { api, calls } = fakeStripe();
    const calculator = new StripeTaxCalculator(api, fakeRedis().redis);
    const first = await calculator.calculate(request);
    const other = await calculator.calculate({ ...request, scope: 'checkout_2' });
    expect(calls.calculations).toHaveLength(2);
    expect(other.reference).not.toBe(first.reference);
  });

  it('reports an address Stripe cannot tax as TaxAddressError, and passes other failures on', async () => {
    const { api } = fakeStripe();
    let failure: Error & { code?: string } = Object.assign(new Error('bad location'), {
      code: 'customer_tax_location_invalid',
    });
    api.tax.calculations.create = () => Promise.reject(failure);
    const calculator = new StripeTaxCalculator(api, fakeRedis().redis);
    await expect(calculator.calculate(request)).rejects.toBeInstanceOf(TaxAddressError);
    failure = Object.assign(new Error('connection reset'), { code: 'api_connection_error' });
    await expect(calculator.calculate(request)).rejects.toThrow('connection reset');
  });

  it('ignores a corrupt cache entry rather than trusting it', async () => {
    const { api, calls } = fakeStripe();
    const { redis, store } = fakeRedis();
    const calculator = new StripeTaxCalculator(api, redis);
    await calculator.calculate(request);
    for (const key of store.keys())
      store.set(key, JSON.stringify({ taxMinor: -5, reference: 'x' }));
    const result = await calculator.calculate(request);
    expect(result.tax.amountMinor).toBe(6_895);
    expect(calls.calculations).toHaveLength(2);
  });

  it('records a paid order as a transaction, idempotently keyed by the order', async () => {
    const { api, calls } = fakeStripe();
    const id = await new StripeTaxCalculator(api, fakeRedis().redis).recordTransaction({
      reference: 'taxcalc_9',
      orderId: 'order_9',
      orderNumber: 1009,
    });
    expect(id).toBe('tax_txn_1');
    expect(calls.transactions[0]).toEqual({
      params: {
        calculation: 'taxcalc_9',
        reference: 'order-1009',
        metadata: { order_id: 'order_9' },
      },
      options: { idempotencyKey: 'tax-transaction:order_9' },
    });
  });

  it('reverses a refund: partial by the refunded total (negative), full with no amount (M7)', async () => {
    const { api, calls } = fakeStripe();
    const calculator = new StripeTaxCalculator(api, fakeRedis().redis);
    const partial = await calculator.reverseTransaction({
      transactionReference: 'tax_txn_1',
      refundId: 'refund_1',
      orderNumber: 1009,
      amount: money(2_500),
      mode: 'partial',
    });
    await calculator.reverseTransaction({
      transactionReference: 'tax_txn_2',
      refundId: 'refund_2',
      orderNumber: 1010,
      amount: money(80_000),
      mode: 'full',
    });
    expect(partial).toBe('tax_rev_1');
    expect(calls.reversals).toEqual([
      {
        params: {
          mode: 'partial',
          original_transaction: 'tax_txn_1',
          reference: 'order-1009-refund-refund_1',
          flat_amount: -2_500,
          metadata: { refund_id: 'refund_1' },
        },
        options: { idempotencyKey: 'tax-reversal:refund_1' },
      },
      {
        params: {
          mode: 'full',
          original_transaction: 'tax_txn_2',
          reference: 'order-1010-refund-refund_2',
          metadata: { refund_id: 'refund_2' },
        },
        options: { idempotencyKey: 'tax-reversal:refund_2' },
      },
    ]);
  });
});
