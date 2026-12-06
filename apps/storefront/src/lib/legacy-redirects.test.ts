import { describe, expect, it } from 'vitest';
import { LEGACY_REDIRECTS, resolveLegacyPath } from './legacy-redirects';

describe('Shopify legacy redirects', () => {
  it.each([
    ['/collections/wheels/products/apex-sm-10', '/products/apex-sm-10'],
    ['/collections/all', '/search'],
    ['/products/apex-sm-10.json', '/products/apex-sm-10'],
    ['/products/apex-sm-10.oembed', '/products/apex-sm-10'],
    ['/account/addresses', '/account'],
    ['/cart/add', '/cart'],
    ['/cart/123456:4', '/cart'],
  ])('%s → %s', (from, to) => {
    expect(resolveLegacyPath(from)).toBe(to);
  });

  it('sends Shopify vendor pages to search with the vendor name', () => {
    expect(resolveLegacyPath('/collections/vendors', new URLSearchParams('q=Apex Wheels'))).toBe(
      '/search?q=Apex%20Wheels',
    );
    expect(resolveLegacyPath('/collections/vendors')).toBeNull();
  });

  it.each([
    '/products/apex-sm-10',
    '/collections/wheels',
    '/cart',
    '/search',
    '/account',
    '/account/login',
  ])('leaves %s alone (same path as on Shopify, no redirect loop)', (path) => {
    expect(resolveLegacyPath(path)).toBeNull();
  });

  it('is all permanent (301/308), so ranking moves with the page', () => {
    expect(LEGACY_REDIRECTS.every((rule) => rule.permanent)).toBe(true);
  });
});
