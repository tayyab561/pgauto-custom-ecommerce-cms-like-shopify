import { describe, expect, it } from 'vitest';
import { buildAdminCsp, makeNonce } from './csp';

describe('buildAdminCsp', () => {
  const prod = buildAdminCsp('abc', { dev: false });

  it('runs only nonce-stamped scripts in production, with no eval', () => {
    expect(prod).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(prod).not.toContain('unsafe-eval');
  });

  it('allows no third-party connections, frames, plugins or framing of the admin', () => {
    expect(prod).toContain("connect-src 'self'");
    expect(prod).not.toMatch(/connect-src[^;]*https:/);
    expect(prod).toContain("frame-src 'none'");
    expect(prod).toContain("object-src 'none'");
    expect(prod).toContain("frame-ancestors 'none'");
    expect(prod).toContain("base-uri 'none'");
    expect(prod).toContain('upgrade-insecure-requests');
  });

  it('relaxes only what the dev server needs in development', () => {
    const dev = buildAdminCsp('abc', { dev: true });
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).not.toContain('upgrade-insecure-requests');
  });
});

describe('makeNonce', () => {
  it('is 128 random bits and differs each time', () => {
    const a = makeNonce();
    expect(Buffer.from(a, 'base64')).toHaveLength(16);
    expect(makeNonce()).not.toBe(a);
  });
});
