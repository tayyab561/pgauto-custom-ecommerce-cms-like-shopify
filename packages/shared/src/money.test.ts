import { describe, expect, it } from 'vitest';
import { add, CurrencyMismatchError, format, money, multiply } from './money';

describe('money', () => {
  it('adds amounts in the same currency', () => {
    expect(add(money(1999), money(501))).toEqual(money(2500));
  });

  it('rejects mixed currencies', () => {
    expect(() => add(money(100, 'USD'), money(100, 'EUR'))).toThrow(CurrencyMismatchError);
  });

  it('rejects non-integer amounts', () => {
    expect(() => money(19.99)).toThrow(TypeError);
  });

  it('multiplies by quantity (wheels ship in sets of 4)', () => {
    expect(multiply(money(24999), 4)).toEqual(money(99996));
  });

  it('formats USD from minor units', () => {
    expect(format(money(99996))).toBe('$999.96');
  });
});
