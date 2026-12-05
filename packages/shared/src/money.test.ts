import { describe, expect, it } from 'vitest';
import {
  add,
  allocate,
  changeBasisPoints,
  CurrencyMismatchError,
  format,
  minMoney,
  money,
  multiply,
  parseDecimalToMinor,
  percentageOf,
  subtract,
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

describe('discount arithmetic', () => {
  it('subtracts and picks the smaller amount', () => {
    expect(subtract(money(1000), money(250))).toEqual(money(750));
    expect(minMoney(money(300), money(200))).toEqual(money(200));
    expect(() => subtract(money(1, 'USD'), money(1, 'EUR'))).toThrow(CurrencyMismatchError);
  });

  it('takes a percentage in basis points, rounding down', () => {
    expect(percentageOf(money(99_999), 1000)).toEqual(money(9_999)); // 10% of $999.99
    expect(percentageOf(money(333), 3333)).toEqual(money(110)); // 110.98… → 110
    expect(percentageOf(money(5000), 10_000)).toEqual(money(5000));
    expect(() => percentageOf(money(100), 10_001)).toThrow(RangeError);
    expect(() => percentageOf(money(100), 12.5)).toThrow(TypeError);
  });

  it('allocates exactly, in proportion, with the remainder to the largest fractions', () => {
    const parts = [money(100_000), money(50_000), money(50_000)];
    expect(allocate(money(1000), parts)).toEqual([money(500), money(250), money(250)]);
    const odd = allocate(money(100), [money(100), money(100), money(100)]);
    expect(odd.map((m) => m.amountMinor)).toEqual([34, 33, 33]);
    expect(odd.reduce((s, m) => s + m.amountMinor, 0)).toBe(100);
    expect(allocate(money(0), [money(5), money(7)])).toEqual([money(0), money(0)]);
    expect(() => allocate(money(13), [money(5), money(7)])).toThrow(RangeError);
  });
});
