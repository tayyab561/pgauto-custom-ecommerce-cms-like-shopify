import { describe, expect, it } from 'vitest';
import { isProxiedApiPath } from './proxy';

describe('API proxy allowlist', () => {
  it.each([
    '/api/v1/carts/current',
    '/api/v1/carts/current/lines/abc',
    '/api/v1/checkouts',
    '/api/v1/checkouts/c1/payment',
    '/api/v1/auth/customer/login',
    '/api/v1/account/orders',
    '/api/v1/order-status/o1/token',
    '/api/v1/storefront/products',
  ])('proxies shopper route %s', (path) => {
    expect(isProxiedApiPath(path)).toBe(true);
  });

  it.each([
    '/api/v1/carts',
    '/api/v1/products',
    '/api/v1/orders/o1/refunds',
    '/api/v1/webhooks/stripe',
    '/api/v1/auth/admin/login',
    '/api/v1/inventory/levels',
    '/api/v1/checkoutsX',
    '/products/x',
  ])('does not expose %s through the storefront', (path) => {
    expect(isProxiedApiPath(path)).toBe(false);
  });
});
