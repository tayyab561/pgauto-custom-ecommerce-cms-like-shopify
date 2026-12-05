import { describe, expect, it } from 'vitest';
import {
  add,
  changeBasisPoints,
  CurrencyMismatchError,
  format,
  money,
  multiply,
  parseDecimalToMinor,
} from './money';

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

describe('parseDecimalToMinor', () => {
  it.each([
    ['123.45', 12345],
    ['7', 700],
    ['0.5', 50],
    ['$1,299.50', 129950],
    [' 10.10 ', 1010],
  ])('reads %s exactly', (raw, minor) => {
    expect(parseDecimalToMinor(raw)).toBe(minor);
  });

  it.each(['12.345', '-5', 'abc', '', '1,23', '1e3', '0x10'])('refuses %s', (raw) => {
    expect(parseDecimalToMinor(raw)).toBeNull();
  });

  it('never goes through a float (0.29 * 100 is 28.999…)', () => {
    expect(parseDecimalToMinor('0.29')).toBe(29);
    expect(parseDecimalToMinor('1.15')).toBe(115);
  });
});

describe('changeBasisPoints', () => {
  it('measures relative change in integer basis points', () => {
    expect(changeBasisPoints(1000, 1500)).toBe(5000);
    expect(changeBasisPoints(1000, 400)).toBe(6000);
    expect(changeBasisPoints(1000, 1000)).toBe(0);
    expect(changeBasisPoints(0, 1)).toBe(Number.MAX_SAFE_INTEGER);
  });
});
