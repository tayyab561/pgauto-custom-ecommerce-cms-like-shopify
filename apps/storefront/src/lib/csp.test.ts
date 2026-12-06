import { describe, expect, it } from 'vitest';
import { buildCsp, isOrderStatusPath, makeNonce, ORDER_STATUS_HEADERS } from './csp';
import { middleware, config } from '../middleware';
import { NextRequest } from 'next/server';

function directive(csp: string, name: string): string[] {
  const part = csp.split('; ').find((d) => d.startsWith(`${name} `));
  return part ? part.split(' ').slice(1) : [];
}

describe('storefront CSP (pre-launch)', () => {
  const csp = buildCsp('abc123', { dev: false });

  it('runs only nonced scripts plus what they load, and Stripe.js', () => {
    const script = directive(csp, 'script-src');
    expect(script).toContain("'nonce-abc123'");
    expect(script).toContain("'strict-dynamic'");
    expect(script).toContain('https://js.stripe.com');
    expect(script).not.toContain("'unsafe-inline'");
    expect(script).not.toContain("'unsafe-eval'");
  });

  it('allows the Stripe payment frames and API, and nothing else framed or framing', () => {
    expect(directive(csp, 'frame-src')).toEqual([
      'https://js.stripe.com',
      'https://*.js.stripe.com',
      'https://hooks.stripe.com',
    ]);
    expect(directive(csp, 'connect-src')).toEqual(["'self'", 'https://api.stripe.com']);
    expect(directive(csp, 'frame-ancestors')).toEqual(["'none'"]);
    expect(directive(csp, 'object-src')).toEqual(["'none'"]);
    expect(directive(csp, 'base-uri')).toEqual(["'none'"]);
    expect(directive(csp, 'form-action')).toEqual(["'self'"]);
    expect(csp).toContain('upgrade-insecure-requests');
  });

  it('loosens only for the dev server', () => {
    const dev = buildCsp('n', { dev: true });
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'");
    expect(dev).not.toContain('upgrade-insecure-requests');
  });

  it('makes a fresh 128-bit nonce each time', () => {
    const a = makeNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(makeNonce()).not.toBe(a);
  });

  it('sets the same nonce on the request (for Next) and the response', () => {
    const res = middleware(new NextRequest('https://shop.example.com/products/x'));
    const header = res.headers.get('Content-Security-Policy')!;
    const nonce = /'nonce-([^']+)'/.exec(header)![1];
    expect(nonce).toBeTruthy();
    // NextResponse.next({ request: { headers } }) forwards overridden request headers like this.
    expect(res.headers.get('x-middleware-request-x-nonce')).toBe(nonce);
    expect(res.headers.get('x-middleware-request-content-security-policy')).toBe(header);
    expect(res.headers.get('Referrer-Policy')).toBeNull();
  });

  it('keeps order-status tokens out of Referer headers and caches', () => {
    const res = middleware(new NextRequest('https://shop.example.com/orders/status/ord_1/tok'));
    for (const { key, value } of ORDER_STATUS_HEADERS) expect(res.headers.get(key)).toBe(value);
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(isOrderStatusPath('/orders/status/a/b')).toBe(true);
    expect(isOrderStatusPath('/orders')).toBe(false);
  });

  it('skips the proxied API and static assets', () => {
    const source = config.matcher[0]!.source;
    const re = new RegExp(`^${source}$`);
    expect(re.test('/products/x')).toBe(true);
    expect(re.test('/orders/status/a/b')).toBe(true);
    expect(re.test('/api/v1/carts/current')).toBe(false);
    expect(re.test('/_next/static/chunk.js')).toBe(false);
  });
});
