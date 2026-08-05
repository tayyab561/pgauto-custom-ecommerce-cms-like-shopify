/**
 * Money is always integer minor units (cents) plus a currency code.
 * This module is the only place money arithmetic is allowed to live.
 */
export interface Money {
  amountMinor: number;
  currency: string;
}

export class CurrencyMismatchError extends Error {
  constructor(a: string, b: string) {
    super(`Currency mismatch: ${a} vs ${b}`);
    this.name = 'CurrencyMismatchError';
  }
}

function assertInteger(value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(`Money amounts must be safe integers, got: ${value}`);
  }
}

export function money(amountMinor: number, currency = 'USD'): Money {
  assertInteger(amountMinor);
  return { amountMinor, currency };
}

export function add(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
  return money(a.amountMinor + b.amountMinor, a.currency);
}

export function multiply(m: Money, quantity: number): Money {
  assertInteger(quantity);
  return money(m.amountMinor * quantity, m.currency);
}

export function format(m: Money, locale = 'en-US'): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: m.currency,
  }).format(m.amountMinor / 100);
}
