import { createHash } from 'node:crypto';
import { type Money, money } from '@pgautohub/shared';
import type { RedisService } from '../common/redis.service';
import { TaxAddressError, type TaxCalculator, type TaxRequest, type TaxResult } from './tax';

/**
 * Stripe Tax (ADR 0002: buy, don't build). Checkout quotes tax with a Tax
 * Calculation; once the order is paid, the reconcile job turns that
 * calculation into a Tax Transaction, which is what Stripe's filing reports
 * count. A calculation that never becomes a transaction (an abandoned
 * checkout) is never reported.
 *
 * Prices are tax-exclusive (US sales tax is added on top). Products carry no
 * tax code of their own yet, so Stripe applies the account's default product
 * tax code — set it to tangible goods in the Stripe dashboard. Shipping is
 * sent as its own amount because its taxability differs by state.
 *
 * Calculations are cached in Redis for 10 minutes by a hash of the request:
 * the checkout view quotes on every load, and the same cart, address and rate
 * should not be a new API call each time. The cached calculation is still
 * the one the order records and later commits.
 *
 * Called outside database transactions only (see tax.ts).
 */

/** The slice of the Stripe client this calculator uses: easy to fake in tests. */
export interface StripeTaxApi {
  tax: {
    calculations: {
      create(params: {
        currency: string;
        line_items: Array<{
          amount: number;
          quantity: number;
          reference: string;
          tax_behavior: 'exclusive';
        }>;
        shipping_cost: { amount: number; tax_behavior: 'exclusive' };
        customer_details: {
          address: {
            line1: string;
            line2?: string;
            city: string;
            state: string;
            postal_code: string;
            country: string;
          };
          address_source: 'shipping';
        };
      }): Promise<{ id: string | null; tax_amount_exclusive: number; currency: string }>;
    };
    transactions: {
      createFromCalculation(
        params: { calculation: string; reference: string; metadata?: Record<string, string> },
        options: { idempotencyKey: string },
      ): Promise<{ id: string }>;
      createReversal(
        params: {
          mode: 'full' | 'partial';
          original_transaction: string;
          reference: string;
          flat_amount?: number;
          metadata?: Record<string, string>;
        },
        options: { idempotencyKey: string },
      ): Promise<{ id: string }>;
    };
  };
}

const CACHE_SECONDS = 600;
export const TAX_CACHE_PREFIX = 'taxcalc:';

export class StripeTaxCalculator implements TaxCalculator {
  readonly provider = 'stripe';

  constructor(
    private readonly stripe: StripeTaxApi,
    private readonly redis: RedisService,
  ) {}

  async calculate(request: TaxRequest): Promise<TaxResult> {
    const params = {
      currency: request.currency.toLowerCase(),
      line_items: request.lines.map((line) => ({
        amount: line.amount.amountMinor,
        quantity: line.quantity,
        // Unique per line within a calculation; the SKU says what was taxed.
        reference: `${line.sku}:${line.variantId}`.slice(0, 500),
        tax_behavior: 'exclusive' as const,
      })),
      shipping_cost: { amount: request.shipping.amountMinor, tax_behavior: 'exclusive' as const },
      customer_details: {
        address: {
          line1: request.shipTo.line1,
          ...(request.shipTo.line2 ? { line2: request.shipTo.line2 } : {}),
          city: request.shipTo.city,
          state: request.shipTo.region,
          postal_code: request.shipTo.postalCode,
          country: request.shipTo.countryCode,
        },
        address_source: 'shipping' as const,
      },
    };

    // Scoped to the checkout: one calculation per checkout, never shared by two
    // orders (a calculation can be turned into a tax transaction only once).
    const key =
      TAX_CACHE_PREFIX +
      createHash('sha256')
        .update(JSON.stringify({ scope: request.scope, params }))
        .digest('hex');
    const cached = await this.readCache(key, request.currency);
    if (cached) return cached;

    let calculation: Awaited<ReturnType<StripeTaxApi['tax']['calculations']['create']>>;
    try {
      calculation = await this.stripe.tax.calculations.create(params);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'customer_tax_location_invalid') {
        throw new TaxAddressError();
      }
      throw err;
    }
    if (!calculation.id) throw new Error('Stripe Tax returned a calculation without an id');
    const result: TaxResult = {
      tax: money(calculation.tax_amount_exclusive, request.currency),
      provider: this.provider,
      reference: calculation.id,
    };
    await this.redis.client
      .set(
        key,
        JSON.stringify({ taxMinor: result.tax.amountMinor, reference: result.reference }),
        'EX',
        CACHE_SECONDS,
      )
      .catch(() => undefined);
    return result;
  }

  async recordTransaction(input: {
    reference: string;
    orderId: string;
    orderNumber: number;
  }): Promise<string> {
    const transaction = await this.stripe.tax.transactions.createFromCalculation(
      {
        calculation: input.reference,
        reference: `order-${input.orderNumber}`,
        metadata: { order_id: input.orderId },
      },
      { idempotencyKey: `tax-transaction:${input.orderId}` },
    );
    return transaction.id;
  }

  /**
   * M7: a refund's reversal. Partial reversals use `flat_amount` — the
   * refunded total, tax included, as a negative number — which Stripe spreads
   * across the transaction's lines and shipping in proportion.
   */
  async reverseTransaction(input: {
    transactionReference: string;
    refundId: string;
    orderNumber: number;
    amount: Money;
    mode: 'full' | 'partial';
  }): Promise<string> {
    const reversal = await this.stripe.tax.transactions.createReversal(
      {
        mode: input.mode,
        original_transaction: input.transactionReference,
        reference: `order-${input.orderNumber}-refund-${input.refundId}`.slice(0, 500),
        ...(input.mode === 'partial' ? { flat_amount: -input.amount.amountMinor } : {}),
        metadata: { refund_id: input.refundId },
      },
      { idempotencyKey: `tax-reversal:${input.refundId}` },
    );
    return reversal.id;
  }

  private async readCache(key: string, currency: string): Promise<TaxResult | null> {
    // A cache outage only costs an API call; it never fails the checkout.
    const raw = await this.redis.client.get(key).catch(() => null);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as { taxMinor?: unknown; reference?: unknown };
      if (
        typeof value.taxMinor !== 'number' ||
        !Number.isInteger(value.taxMinor) ||
        value.taxMinor < 0 ||
        typeof value.reference !== 'string'
      ) {
        return null;
      }
      return {
        tax: money(value.taxMinor, currency),
        provider: this.provider,
        reference: value.reference,
      };
    } catch {
      return null;
    }
  }
}
