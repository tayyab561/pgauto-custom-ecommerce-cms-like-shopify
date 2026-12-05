import { Logger, type Provider } from '@nestjs/common';
import { type Money, type UsAddress, money } from '@pgautohub/shared';
import { RedisService } from '../common/redis.service';
import { createStripeClient } from '../payments/stripe-gateway';
import { StripeTaxCalculator } from './stripe-tax';

/**
 * The tax seam (ADR 0002: tax = Stripe Tax — buy, don't build).
 *
 * Checkout asks a TaxCalculator for the tax on a priced cart and never
 * computes tax itself. M5 ships the interface and a calculator that charges
 * no tax, usable in development and tests only; M6 added the Stripe Tax
 * calculator (stripe-tax.ts), whose calculation id the order records and the
 * payments reconcile job commits once the order is paid.
 *
 * A calculator may call an external API, so checkout calls it OUTSIDE any
 * database transaction and then re-verifies the cart under lock.
 */
export interface TaxLine {
  variantId: string;
  sku: string;
  quantity: number;
  /** Line total after quantity, before tax. */
  amount: Money;
}

export interface TaxRequest {
  /**
   * Who the calculation is for (the checkout id). A provider that caches must
   * key on it: a Stripe Tax calculation becomes a transaction at most once, so
   * two orders must never share one even when their carts are identical.
   */
  scope: string;
  currency: string;
  lines: TaxLine[];
  shipping: Money;
  shipTo: UsAddress;
}

export interface TaxResult {
  tax: Money;
  /** Which calculator answered: recorded so an order says how its tax was computed. */
  provider: string;
  /** The provider's calculation id (Stripe Tax), null when there is none. */
  reference: string | null;
}

export interface TaxCalculator {
  calculate(request: TaxRequest): Promise<TaxResult>;
  /**
   * Commits a paid order's calculation with the provider (Stripe Tax: a Tax
   * Transaction, which is what filing reports count). Returns the provider's
   * record id. Absent when the provider keeps no record (`none`). Called by
   * the payments reconcile job, never in a request or transaction.
   */
  recordTransaction?(input: {
    reference: string;
    orderId: string;
    orderNumber: number;
  }): Promise<string>;
  /**
   * M7: reverses (part of) a recorded transaction after a refund, so the
   * refunded sale stops counting in filings. `full` only for a refund of the
   * whole order with nothing reversed before it; otherwise `partial` by the
   * refunded amount (tax included). Returns the provider's reversal id.
   * Called by the payments reconcile job only.
   */
  reverseTransaction?(input: TaxReversalRequest): Promise<string>;
}

export interface TaxReversalRequest {
  transactionReference: string;
  refundId: string;
  orderNumber: number;
  amount: Money;
  mode: 'full' | 'partial';
}

export const TAX_CALCULATOR = Symbol('TAX_CALCULATOR');

/**
 * The provider can't tax this ship-to address (Stripe Tax:
 * customer_tax_location_invalid). The shopper must correct it; any other
 * calculator error means tax is unavailable right now.
 */
export class TaxAddressError extends Error {
  constructor(message = 'The shipping address could not be used to calculate tax') {
    super(message);
    this.name = 'TaxAddressError';
  }
}

/** Charges no tax. Refused in production: see taxCalculatorProvider. */
export class NoTaxCalculator implements TaxCalculator {
  calculate(request: TaxRequest): Promise<TaxResult> {
    return Promise.resolve({ tax: money(0, request.currency), provider: 'none', reference: null });
  }
}

/**
 * `TAX_PROVIDER` picks the calculator:
 *   - `stripe` — Stripe Tax (M6); needs STRIPE_SECRET_KEY.
 *   - `none`   — zero tax, development and tests only. Refused in production:
 *     a live store that silently charges no sales tax is a liability, not a
 *     default.
 */
export const taxCalculatorProvider: Provider = {
  provide: TAX_CALCULATOR,
  inject: [RedisService],
  useFactory: (redis: RedisService): TaxCalculator => {
    const provider = process.env.TAX_PROVIDER ?? 'none';
    if (provider === 'stripe') {
      const key = process.env.STRIPE_SECRET_KEY;
      if (!key) throw new Error('TAX_PROVIDER=stripe needs STRIPE_SECRET_KEY');
      return new StripeTaxCalculator(createStripeClient(key), redis);
    }
    if (provider !== 'none') throw new Error(`Unknown TAX_PROVIDER: ${provider}`);
    if (process.env.NODE_ENV === 'production') {
      throw new Error('TAX_PROVIDER=none is not allowed in production: set TAX_PROVIDER=stripe');
    }
    new Logger('Tax').warn('TAX_PROVIDER=none: orders are placed with zero tax (dev/test only)');
    return new NoTaxCalculator();
  },
};
