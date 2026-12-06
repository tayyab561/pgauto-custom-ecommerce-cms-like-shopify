import { describe, expect, it } from 'vitest';
import { addressToForm, EMPTY_ADDRESS, formToAddress } from './address';
import { readFragmentToken } from './fragment-token';
import { orderKeyFor } from './idempotency';
import { formatMoney, formatPriceRange, formatSetPrice, quantityRuleLabel } from './format';
import { loadStripe } from './stripe-js';

describe('address form', () => {
  const filled = {
    ...EMPTY_ADDRESS,
    firstName: ' Pat ',
    lastName: 'Driver',
    line1: '100 Main St',
    city: 'Orlando',
    region: 'FL',
    postalCode: '32801',
  };

  it('omits blank optional fields and adds the country', () => {
    const result = formToAddress(filled);
    expect(result).toEqual({
      ok: true,
      address: {
        firstName: 'Pat',
        lastName: 'Driver',
        line1: '100 Main St',
        city: 'Orlando',
        region: 'FL',
        postalCode: '32801',
        countryCode: 'US',
      },
    });
    if (result.ok)
      expect(addressToForm(result.address)).toMatchObject({ company: '', firstName: 'Pat' });
  });

  it('reports the same rules the API enforces', () => {
    const result = formToAddress({ ...filled, postalCode: '3280', region: 'ZZ', city: '' });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(Object.keys(result.errors).sort()).toEqual(['city', 'postalCode', 'region']);
  });
});

describe('readFragmentToken', () => {
  const token = 'a'.repeat(43);
  it('reads a well-formed token from the fragment only', () => {
    expect(readFragmentToken(`#token=${token}`)).toBe(token);
    expect(readFragmentToken('#token=short')).toBeNull();
    expect(readFragmentToken('')).toBeNull();
  });
});

describe('orderKeyFor', () => {
  it('returns the same key for the same checkout until the tab closes', () => {
    const store = new Map<string, string>();
    const backing = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    const first = orderKeyFor('c1', backing, () => '0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(first).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(orderKeyFor('c1', backing, () => 'another-uuid-value-123')).toBe(first);
    expect(orderKeyFor('c2', backing, () => 'another-uuid-value-123')).toBe(
      'another-uuid-value-123',
    );
  });
});

describe('format', () => {
  it('formats through the shared money utils', () => {
    expect(formatMoney(29999)).toBe('$299.99');
    expect(formatPriceRange(1000, 1000)).toBe('$10.00');
    expect(formatPriceRange(1000, 2500)).toBe('$10.00 – $25.00');
    expect(formatSetPrice(29999, 4)).toBe('$1,199.96');
  });

  it('describes quantity rules', () => {
    expect(quantityRuleLabel(1, 1)).toBeNull();
    expect(quantityRuleLabel(4, 4)).toBe('Sold in sets of 4');
    expect(quantityRuleLabel(2, 1)).toBe('Minimum 2, then in steps of 1');
  });
});

describe('loadStripe', () => {
  it('refuses a missing or secret key before loading anything', async () => {
    await expect(loadStripe('')).rejects.toThrow(/publishable key/);
    await expect(loadStripe('sk_test_abc')).rejects.toThrow(/publishable key/);
  });
});
