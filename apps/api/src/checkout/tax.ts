import { Logger, type Provider } from '@nestjs/common';
import { type Money, type UsAddress, money } from '@pgautohub/shared';

/**
 * The tax seam (ADR 0002: tax = Stripe Tax — buy, don't build).
 *
 * Checkout asks a TaxCalculator for the tax on a priced cart and never
 * computes tax itself. M5 ships the interface and a calculator that charges
 * no tax, usable in development and tests only; M6 adds the Stripe Tax
 * calculator next to the PaymentIntent it belongs with (a Stripe Tax
 * calculation is referenced when the payment is created).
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
}

export const TAX_CALCULATOR = Symbol('TAX_CALCULATOR');

/** Charges no tax. Refused in production: see taxCalculatorProvider. */
export class NoTaxCalculator implements TaxCalculator {
  calculate(request: TaxRequest): Promise<TaxResult> {
    return Promise.resolve({ tax: money(0, request.currency), provider: 'none', reference: null });
  }
}

/**
 * `TAX_PROVIDER` picks the calculator. Only `none` exists until M6, and it
 * refuses to start in production: a live store that silently charges no
 * sales tax is a liability, not a default.
 */
export const taxCalculatorProvider: Provider = {
  provide: TAX_CALCULATOR,
  useFactory: (): TaxCalculator => {
    const provider = process.env.TAX_PROVIDER ?? 'none';
    if (provider !== 'none') throw new Error(`Unknown TAX_PROVIDER: ${provider}`);
    if (process.env.NODE_ENV === 'production') {
      throw new Error('TAX_PROVIDER=none is not allowed in production (Stripe Tax arrives in M6)');
    }
    new Logger('Tax').warn('TAX_PROVIDER=none: orders are placed with zero tax (dev/test only)');
    return new NoTaxCalculator();
  },
};
