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

/**
 * Parses a decimal currency string from a supplier file ("123.45", "$1,299.5",
 * "7") into integer minor units without ever touching a float. More than two
 * decimal places, a negative, or anything else returns null: a cost that
 * cannot be read exactly is an error row, never a rounding.
 */
export function parseDecimalToMinor(raw: string): number | null {
  const value = raw.trim().replace(/^\$/, '');
  if (!/^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole = '0', fraction = ''] = value.replace(/,/g, '').split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * Size of a change between two amounts, in basis points of the original
 * (10000 = 100%), rounded down. Integer arithmetic only. From zero, any
 * increase counts as an unbounded swing.
 */
export function changeBasisPoints(fromMinor: number, toMinor: number): number {
  assertInteger(fromMinor);
  assertInteger(toMinor);
  if (fromMinor === toMinor) return 0;
  if (fromMinor === 0) return Number.MAX_SAFE_INTEGER;
  return Math.floor((Math.abs(toMinor - fromMinor) * 10_000) / Math.abs(fromMinor));
}

export function subtract(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
  return money(a.amountMinor - b.amountMinor, a.currency);
}

export function minMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) throw new CurrencyMismatchError(a.currency, b.currency);
  return a.amountMinor <= b.amountMinor ? a : b;
}

/**
 * `basisPoints` (10000 = 100%) of an amount, rounded down to a whole minor
 * unit: a percentage discount never gives away a fraction of a cent more
 * than it says. Integer arithmetic only.
 */
export function percentageOf(m: Money, basisPoints: number): Money {
  assertInteger(basisPoints);
  if (basisPoints < 0 || basisPoints > 10_000) {
    throw new RangeError(`Basis points must be 0–10000, got: ${basisPoints}`);
  }
  if (m.amountMinor < 0) throw new RangeError('percentageOf needs a non-negative amount');
  return money(Math.floor((m.amountMinor * basisPoints) / 10_000), m.currency);
}

/**
 * Splits `total` across `parts` in proportion to their amounts, in whole
 * minor units that add up to `total` exactly (largest remainder; ties go to
 * the earlier part). Used to spread an order discount over its lines, so the
 * tax provider is asked about what each line really costs.
 */
export function allocate(total: Money, parts: readonly Money[]): Money[] {
  for (const part of parts) {
    if (part.currency !== total.currency) {
      throw new CurrencyMismatchError(total.currency, part.currency);
    }
    if (part.amountMinor < 0) throw new RangeError('allocate needs non-negative parts');
  }
  if (total.amountMinor < 0) throw new RangeError('allocate needs a non-negative total');
  const sum = parts.reduce((acc, p) => acc + p.amountMinor, 0);
  if (total.amountMinor > sum) throw new RangeError('Cannot allocate more than the parts hold');
  if (sum === 0) return parts.map(() => money(0, total.currency));

  const shares = parts.map((p, index) => {
    const exact = p.amountMinor * total.amountMinor;
    return { index, floor: Math.floor(exact / sum), remainder: exact % sum };
  });
  let left = total.amountMinor - shares.reduce((acc, s) => acc + s.floor, 0);
  const byRemainder = [...shares].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const share of byRemainder) {
    if (left === 0) break;
    share.floor += 1;
    left -= 1;
  }
  return shares.map((s) => money(s.floor, total.currency));
}

/**
 * A plain decimal string ("199.99") for machine-readable markup: schema.org
 * `price` and the GMC feed want a number without a currency symbol. Built from
 * the integer digits, never a float, so 29 cents is "0.29" and not
 * "0.28999…". Two decimal places: this store sells in USD only.
 */
export function toDecimalString(m: Money): string {
  assertInteger(m.amountMinor);
  const digits = String(Math.abs(m.amountMinor)).padStart(3, '0');
  const sign = m.amountMinor < 0 ? '-' : '';
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
